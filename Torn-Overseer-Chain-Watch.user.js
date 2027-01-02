// ==UserScript==
// @name         Torn Overseer Chain Watch
// @namespace    torn-overseer
// @version      0.40.0
// @description  Watcher-focused chain HUD, docked as an Overseer bar in Torn's sidebar (pop it out for the full panel): zero-lag live drop timer + hits from Torn, opt-in drop/shift alarms (sound/vibrate/flash), active + your-slot highlight, shift signup, and the War Room (reserve targets, claims, war rules) during a war. Leadership also gets the Command bar on the faction page and message templates on the Compose page. Read-only — never attacks for you.
// @author       OverSeerFulgrim, BreadHerring
// @license      MIT
// @icon         https://tornoverseer.com/favicon-32.png
// @icon64       https://tornoverseer.com/icon-64.png
// @supportURL   https://github.com/OverSeerFulgrim/TornOverseerScripts/issues
// @downloadURL  https://raw.githubusercontent.com/OverSeerFulgrim/TornOverseerScripts/main/Torn-Overseer-Chain-Watch.user.js
// @updateURL    https://raw.githubusercontent.com/OverSeerFulgrim/TornOverseerScripts/main/Torn-Overseer-Chain-Watch.user.js
// @match        https://www.torn.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_notification
// @connect      ijolgywtybadfuvyopeg.supabase.co
// @connect      api.torn.com
// @connect      ffscouter.com
// @run-at       document-end
// ==/UserScript==

(function () {
  "use strict";

  // Under Node (the unit tests) there is no window/document. The pure logic below — chain
  // parsing, freshness maths, shift resolution — is where the bugs that reached members
  // actually lived, and none of it needs a DOM. Guarding the two browser-only touchpoints
  // (this load-once latch, and boot() at the very bottom) makes that logic testable while
  // staying completely inert in the userscript itself.
  const IS_BROWSER = typeof window !== "undefined" && typeof document !== "undefined";
  if (IS_BROWSER) {
    if (window.__tornOverseerChainWatchLoaded) return;
    window.__tornOverseerChainWatchLoaded = true;
  }

  // Read the version from the userscript header via GM_info so it can NEVER drift from
  // @version again (it silently sat at 0.18.0 through two releases, which made the
  // backend's min_script_version handshake declare up-to-date users "out of date" and
  // disable their actions). The literal is only a fallback for hosts without GM_info.
  const VERSION =
    (typeof GM_info === "object" && GM_info && GM_info.script && typeof GM_info.script.version === "string"
      ? GM_info.script.version
      : "") || "0.40.0";
  const UPDATE_URL = "https://raw.githubusercontent.com/OverSeerFulgrim/TornOverseerScripts/main/Torn-Overseer-Chain-Watch.user.js";
  // The Overseer web app host — used for the "open the site to publish" deep-link and the
  // manual paste-a-link placeholder in Settings. (The script no longer runs on the site;
  // signup links are bound by pasting them in Settings, not auto-captured.)
  const OVERSEER_HOST = "tornoverseer.com";
  const DEFAULT_FUNCTIONS_URL = "https://ijolgywtybadfuvyopeg.supabase.co/functions/v1";
  const DEFAULT_ANON_KEY = "sb_publishable_Kz_QcUJAD6wzEdCEr6FbSg_3TO5JXek";
  const PDA_API_KEY = "###PDA-APIKEY###";
  const COMMENT = "TornOverseerChainWatch";
  const BONUS_MILESTONES = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 25000, 50000, 100000];

  // Live-data polling cadence. While a chain is live the HUD is fetched STRAIGHT from
  // Torn (member key) so the hit count + drop timer match torn.com with no backend lag;
  // between chains it eases off, and while hidden it barely ticks.
  const LIVE_POLL_MS = 3000;
  const IDLE_POLL_MS = 20000;
  const HIDDEN_POLL_MS = 60000;
  // v0.30.2: how often the Bank queue / your own request is re-read in the background so
  // the TO launcher can badge it. Overseer-only (no Torn API cost); foreground tab only.
  const BANK_POLL_MS = 60000;
  // Torn allows 100 req/min per ACCOUNT — not per key, so issuing a second key buys
  // nothing. That one budget is shared with every window this script runs in AND every
  // other script the member uses, whatever key each holds. A flat 3s chain poll spent
  // 20/min of it around the clock, most of it on nothing: the drop timer counts down
  // locally between polls anyway, so re-confirming it every 3s only buys something near
  // the drop. Above RELAXED_ABOVE_SEC we ease off; inside it we go back to full speed.
  //
  // The handover point carries real margin on purpose. A relaxed reading can overstate the
  // time left by nearly a full poll interval (~10s), and we then wait another interval
  // before re-reading — so the switch has to happen ~20s of truth before it matters. At
  // 120s, fast polling resumes with ~100s genuinely left, comfortably clear of the highest
  // default alarm threshold (60s). This is the margin that keeps PDA honest, since PDA has
  // no sidebar countdown to fall back on.
  const LIVE_POLL_RELAXED_MS = 10000;
  const RELAXED_ABOVE_SEC = 120;
  const ATTACKS_MIN_INTERVAL = 10000;
  const SCHEDULE_MIN_INTERVAL = 25000;
  // Faction roster, fetched with the member's OWN key. This exists because the backend
  // can no longer resolve names for us: since v0.20.0 the script's session is identity-only
  // (no key stored server-side), and the backend's roster cache has a 25s TTL — so unless
  // some keyed caller happened to refresh it in the last 25 seconds, the payload comes back
  // with an empty roster and every name degrades to "ID 12345" with an unknown online dot.
  // We hold the key locally, so we can just resolve names ourselves. Rosters change slowly.
  //
  // ONLINE STATUS does not, though, and it rides along on this same fetch — so a five-minute
  // cadence meant the panel was making minute-to-minute claims ("current watcher is not
  // online", the handoff nag) off data that could be five minutes old. One extra call a
  // minute out of the account's 100/min is a cheap price for not calling a watcher offline
  // while they sit there hitting. Names are unaffected either way; they never go stale.
  const ROSTER_MIN_INTERVAL = 120000;
  const ROSTER_LIVE_INTERVAL = 60000;
  // How long a chain snapshot may go unconfirmed before the panel stops presenting it as
  // live truth. Past this the HUD is badged STALE and says why, instead of quietly showing
  // a frozen hit count next to a countdown that keeps running. The Torn path re-confirms
  // every LIVE_POLL_MS so 30s unconfirmed means it's broken; the backend fallback only
  // refreshes on the throttled schedule poll, so it needs a looser bar not to flap.
  const CHAIN_STALE_MS = 30000;
  const CHAIN_STALE_CACHE_MS = 70000;
  // Backoff for consecutive failed direct-Torn reads, so a rate-limited or broken key is
  // not hammered every 3s (which is what keeps it rate-limited).
  const TORN_BACKOFF_MS = [0, 3000, 8000, 20000, 45000];
  // Notices are EVENTS ("shift claimed", "drops in 10s — HIT NOW"), not conditions, but
  // nothing expired them: only a manual Refresh cleared state.notice, so an alarm's text
  // sat in the panel long after it stopped being true. Errors are exempt — refreshAll
  // clears and re-derives those every poll, so they self-heal.
  const NOTICE_TTL_MS = 20000;

  // Watcher alarms: default seconds-to-drop at which to sound off (once each, per chain
  // run); user-overridable in Settings. Plus how early to warn before your own shift.
  const DEFAULT_DROP_THRESHOLDS = [60, 30, 10];
  const SHIFT_WARN_SECS = 300; // 5-minute heads-up before your shift
  // Online status can be much older than the chain data — it rides the throttled schedule
  // poll and the slow roster fetch, not the fast chain one. Past this the panel stops
  // ASSERTING whether a watcher is online; "they aren't online" is a claim worth being sure
  // of before it wakes someone up. One bar for every source (backend payload, our own
  // roster read, a hit we watched land), or the panel would end up trusting a five-minute
  // roster while distrusting a three-minute payload. It sits clear of both refresh cadences
  // above on purpose: at 60s live / 120s idle a healthy panel never trips it, so tripping
  // it means the status really has stopped refreshing — no faction API access, a dead poll
  // — rather than the panel flapping on a boundary.
  const STATUS_STALE_MS = 180000;
  const PACE_MIN_WINDOW_SEC = 10; // don't compute a hit/min pace off too short a sample
  const HANDOFF_WARN_SECS = 600; // start nagging about the next watcher 10m before your shift ends

  const STORE = {
    tornKey: "tocw_torn_key",
    functionsUrl: "tocw_functions_url",
    anonKey: "tocw_anon_key",
    sessionToken: "tocw_session_token",
    signupToken: "tocw_signup_token",
    claimSecret: "tocw_claim_secret",
    signupIdentity: "tocw_signup_identity",
    collapsed: "tocw_collapsed",
    hidden: "tocw_hidden",
    // v0.35.0: the Overseer bar in Torn's sidebar — "sidebar" (docked) or "float" (popped out).
    dockMode: "tocw_dock_mode",
    dockOpen: "tocw_dock_open",
    position: "tocw_position",
    size: "tocw_size",
    launcherPos: "tocw_launcher_pos",
    // v0.30.2 launcher badge: open bank request ids already looked at (stops the pulse),
    // and the newest "your money was sent" time already looked at (clears the tick).
    bankSeen: "tocw_bank_seen",
    bankPaidSeen: "tocw_bank_paid_seen",
    alarm: "tocw_alarm",
    alarmSound: "tocw_alarm_sound",
    alarmVibrate: "tocw_alarm_vibrate",
    alarmFlash: "tocw_alarm_flash",
    alarmNotify: "tocw_alarm_notify",
    alarmThresholds: "tocw_alarm_thresholds",
    wakeLock: "tocw_wakelock",
    focus: "tocw_focus",
    alarmVolume: "tocw_alarm_volume",
    alarmTone: "tocw_alarm_tone",
    chainGoal: "tocw_chain_goal",
    hitUrl: "tocw_hit_url",
    autoFocus: "tocw_auto_focus",
    alarmVoice: "tocw_alarm_voice",
    celebrate: "tocw_celebrate",
    targetIds: "tocw_target_ids",
    targetIndex: "tocw_target_index",
    // v0.36.0 favourites: { [playerId]: name } for the hit list, filled by the ☆ buttons.
    targetNames: "tocw_target_names",
    // Which panel tab is open (chain | war | bank). A tab that isn't available falls
    // back to chain (v0.34.0 removed Leadership; a saved "leadership" lands on chain).
    tab: "tocw_tab",
    // v0.32.0 War tab: All / Priority on the board, the war whose NEW tag was seen, and the
    // optional FF Scouter key (a third-party key, so GM-only like the Torn key).
    warView: "tocw_war_view",
    warSeenRoom: "tocw_war_seen_room",
    ffKey: "tocw_ff_key",
    // v0.39.0 (WO-259) Command bar + Compose tools: the on/off choice, whether the site last
    // said this key's owner has Leadership access, and the answers kept between Torn pages.
    leaderTools: "tocw_leader_tools",
    leaderAccess: "tocw_leader_access",
    leaderCache: "tocw_leader_cache",
  };

  // Secrets must live in the userscript manager's per-script GM storage ONLY — never
  // in page (torn.com) localStorage, which the site's own scripts can read. If GM
  // storage is unavailable we refuse to persist them rather than leak to the page.
  // The signup token is a capability (posted in faction chat, but still) and the claim
  // secret proves ownership of a slot, so both are GM-only too.
  const SECRET_KEYS = new Set([STORE.tornKey, STORE.sessionToken, STORE.signupToken, STORE.claimSecret, STORE.ffKey,
    // Not a key, but it holds members' flags and leadership's mails: never page-readable.
    STORE.leaderCache]);

  function hasGmStorage() {
    return typeof GM_getValue === "function" && typeof GM_setValue === "function";
  }

  const state = {
    // Panel tab: "chain" | "war" | "bank".
    tab: ["bank", "war"].includes(readString(STORE.tab, "chain")) ? readString(STORE.tab, "chain") : "chain",
    // v0.32.0 War tab (only while a War Room is open).
    war: freshWarState(),
    // WO-36 Bank tab: the member's own vault request + (bankers) the queue.
    bank: {
      status: null, queue: null, loading: false, error: null, notice: null, loadedAt: 0, amount: "", online: false, note: "", busy: false,
      seen: readIdList(STORE.bankSeen),
      paidSeenAt: readString(STORE.bankPaidSeen, ""),
    },
    loading: false,
    error: null,
    notice: null,
    watch: null,
    signup: null,
    chain: null,
    attacks: null,
    // Where the live chain HUD/leaderboard currently come from: "torn" (zero-lag,
    // direct from the member key), "cache" (Overseer fallback), or null (nothing yet).
    liveSource: null,
    settingsOpen: false,
    scriptTooOld: false,
    collapsed: readBool(STORE.collapsed, false),
    // Fully hidden: only the "TO" launcher shows. Distinct from collapsed (which
    // keeps a compact header). Needed on mobile PDA where the panel fills the screen.
    hidden: readBool(STORE.hidden, false),
    dock: { mode: readString(STORE.dockMode, "sidebar") === "float" ? "float" : "sidebar", open: readBool(STORE.dockOpen, true) },
    // Watcher alarms (opt-in). Each output channel is independently toggleable.
    alarm: readBool(STORE.alarm, false),
    alarmSound: readBool(STORE.alarmSound, true),
    alarmVibrate: readBool(STORE.alarmVibrate, true),
    alarmFlash: readBool(STORE.alarmFlash, true),
    alarmNotify: readBool(STORE.alarmNotify, false),
    alarmVolume: clampVolume(readNumber(STORE.alarmVolume, 0.3)),
    alarmTone: readString(STORE.alarmTone, "beep") || "beep",
    // Keep the screen awake while on watch (mobile/PDA) so the drop alarm can fire.
    wakeLockEnabled: readBool(STORE.wakeLock, true),
    // Compact "on watch" view: giant drop timer + hits + HIT button, nothing else.
    focus: readBool(STORE.focus, false),
    // Personal PREFERENCES (raw; "" / 0 = "inherit the faction default"). The effective
    // value used everywhere is eff*() = your value ?? the faction's ?? the built-in.
    thresholdsPref: readString(STORE.alarmThresholds, ""),
    chainGoalPref: Math.max(0, Math.round(readNumber(STORE.chainGoal, 0))),
    hitUrlPref: readString(STORE.hitUrl, ""),
    // Your rotating attack list: player ids the HIT button cycles through (one per
    // click). targetIndex is where you are in the loop, persisted across page loads.
    targetIds: parseTargetIds(readString(STORE.targetIds, "")),
    targetIndex: Math.max(0, Math.round(readNumber(STORE.targetIndex, 0))),
    targetFf: { map: {}, sig: "", at: 0, error: null, loading: false },
    // Faction-wide watcher defaults from the backend get payload (migration 0098), or
    // null. Leadership sets these once so every member's panel adopts them.
    factionConfig: null,
    // Auto-enter focus mode while you're the active watcher; speak drop alerts (TTS);
    // flash + chime when a chain-bonus milestone lands.
    autoFocus: readBool(STORE.autoFocus, true),
    alarmVoice: readBool(STORE.alarmVoice, false),
    celebrate: readBool(STORE.celebrate, true),
    // Fire-once bookkeeping so an alarm sounds at each threshold only once per chain
    // run / shift (cleared when the drop timer resets on a fresh hit, or the chain ends).
    firedDrop: new Set(),
    firedShift: new Set(),
    // When the schedule payload (shifts, roster, online status) last loaded successfully.
    scheduleConfirmedAt: null,
    // Faction roster resolved from OUR key: { [playerId]: { name, status } }. Plain object
    // (not a Map) so it survives the JSON round-trip through the cross-tab shared snapshot.
    tornRoster: null,
    // When that roster was fetched. It travels WITH the roster (rather than living in a
    // module-local counter) so a follower tab adopting the leader's snapshot inherits the
    // real age too — otherwise a follower held a perfectly good roster it believed was
    // infinitely old, and refused to vouch for any status in it.
    rosterAt: null,
    // Inline "schedule a chain" form (replaces three chained window.prompt calls). Held in
    // state so a background poll re-rendering the panel can't wipe what's been typed.
    scheduleOpen: false,
    scheduleForm: { title: "", start: "", hours: "6", error: null },
    // "Connection & setup" is a <details>. Its open/closed state lives here so a rebuild
    // can't snap it shut, and so the key gate can send a member straight into it.
    settingsExpandConnection: false,
    connectionWasOpen: false,
    // Inline assign/clear for a shift slot (replaces window.prompt / window.confirm).
    slotAction: null,
    lastRemaining: null,
    // Consecutive direct-Torn chain failures — used to hint at missing faction API access.
    tornFailCount: 0,
    // When the chain snapshot on screen was last CONFIRMED by a successful read (Torn or
    // the backend cache), and the error from the most recent failed read. Without these
    // a failed poll silently left the last chain on screen — still badged LIVE, hits
    // frozen, timer counting down off a dead anchor — until the page was reloaded.
    chainConfirmedAt: null,
    chainStaleError: null,
    // When the drop timer / hit count were last re-anchored to torn.com's own chain bar
    // (see syncChainFromSidebar) — a free truth source that needs no API call. Desktop
    // offers both; the mobile/PDA bar carries the hit count only, no countdown.
    sidebarSyncedAt: null,
    sidebarHitsSyncedAt: null,
    // Best (tightest) estimate of the wall-clock ms at which the chain drops, plus the hit
    // count that estimate belongs to. See noteChainTimer — this is what makes the countdown
    // exact without polling harder, which is the only lever a userscript actually has.
    chainDeadline: null,
    chainRunHits: null,
    // Set when Torn answers with error code 5 (too many requests for this key), which
    // happens when several torn.com windows each run their own 3s poll on one key.
    rateLimited: false,
    // Per-chain lifecycle bookkeeping (post-chain summary, bonus celebration, auto-focus).
    // lastChainId is Torn's own id for the chain run the accumulators below belong to.
    lastChainId: null,
    wasChainActive: false,
    wasOnWatch: false,
    chainPeak: 0,
    chainYourHits: 0,
    chainYourRespect: 0,
    chainSeenTs: new Set(),
    lastBonusPassed: 0,
    chainSummary: null,
  };

  // Parse a free-form list of player ids ("123, 456\n789" / profile links) into a
  // deduped ordered array of positive ints.
  function parseTargetIds(raw) {
    const out = [];
    const seen = new Set();
    for (const m of String(raw || "").matchAll(/\d{1,10}/g)) {
      const n = parseInt(m[0], 10);
      if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  }

  function readNumber(key, fallback) {
    const n = Number(gmGet(key, fallback));
    return Number.isFinite(n) ? n : fallback;
  }

  function clampVolume(v) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.3;
  }

  // The HIT button href is user-set — only allow http(s) (never javascript:/data:).
  // Returns the normalized URL, or "" when nothing usable is set (the caller uses the
  // empty string to mean "no target configured" rather than sending you somewhere random).
  function validHttpUrl(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    try {
      const u = new URL(s);
      if (u.protocol === "http:" || u.protocol === "https:") return u.href;
    } catch {
      /* not a URL */
    }
    return "";
  }

  // Parse a "60,30,10" thresholds string into a sorted-desc list of positive ints.
  // Returns the fallback when nothing valid is given (fallback may be null → null).
  // Valid drop thresholds: whole seconds, 1..3600, deduped, soonest-last. Shared so the
  // member's typed string and the faction's stored array can never normalise differently.
  function normalizeThresholds(values) {
    const nums = values
      .map((n) => Math.trunc(Number(n)))
      .filter((n) => Number.isInteger(n) && n > 0 && n <= 3600);
    const uniq = [...new Set(nums)].sort((a, b) => b - a);
    return uniq.length ? uniq : null;
  }

  function parseThresholds(raw, fallback) {
    return normalizeThresholds(String(raw || "").split(/[\s,]+/))
      || (fallback ? fallback.slice() : null);
  }

  // Clean a faction-supplied threshold array (from watch_config) the same way.
  function cleanThresholdArray(arr) {
    return Array.isArray(arr) ? normalizeThresholds(arr) : null;
  }

  // Thresholds + goal are effective = YOUR preference (if set) ?? the FACTION default ??
  // the built-in. The HIT target URL is PER-MEMBER only (it depends on your own stats),
  // and there's NO sensible universal default — so it's just your value, or "" (unset),
  // in which case the button prompts you to set one instead of linking somewhere wrong.
  function effHitUrl() {
    return validHttpUrl(state.hitUrlPref);
  }
  function effThresholds() {
    return parseThresholds(state.thresholdsPref, null)
      || cleanThresholdArray(state.factionConfig?.drop_thresholds)
      || DEFAULT_DROP_THRESHOLDS.slice();
  }
  function effGoal() {
    if (state.chainGoalPref > 0) return state.chainGoalPref;
    const fac = Math.trunc(Number(state.factionConfig?.chain_goal)) || 0;
    return fac > 0 ? fac : 0;
  }

  // v0.36.0: Torn PDA's GM storage is wiped on every page load, so on PDA every setting
  // (the hit list, its position, alarms, layout) reset after each attack (Xnappum,
  // 2026-11-21). In PDA only, NON-secret settings are mirrored to one page-storage record;
  // a read falls back to it when GM has nothing. Secrets never go here (the session and
  // the FF Scouter key have their own tagged mirrors). Reading the mirror needs no PDA
  // check — off PDA nothing ever writes it — which also avoids racing PDA's bridge at load.
  const PDA_PREFS = "tocw_pda_prefs";

  function readPdaPrefs() {
    try {
      const raw = localStorage.getItem(PDA_PREFS);
      const value = raw ? JSON.parse(raw) : null;
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      return {};
    }
  }

  function writePdaPref(key, value) {
    if (SECRET_KEYS.has(key) || !isTornPda()) return;
    try {
      const prefs = readPdaPrefs();
      prefs[key] = value;
      localStorage.setItem(PDA_PREFS, JSON.stringify(prefs));
    } catch {
      /* storage full or blocked — the setting just lasts for this page, as before */
    }
  }

  function gmGet(key, fallback) {
    try {
      if (typeof GM_getValue === "function") {
        if (SECRET_KEYS.has(key)) return GM_getValue(key, fallback);
        const value = GM_getValue(key);
        if (value !== undefined) return value;
        const prefs = readPdaPrefs();
        return Object.prototype.hasOwnProperty.call(prefs, key) ? prefs[key] : fallback;
      }
    } catch {
      /* ignore */
    }
    // Secrets are NEVER read from page localStorage — a value there would be a leak,
    // not a source of truth. Non-secret UI prefs may still fall back to localStorage.
    if (SECRET_KEYS.has(key)) return fallback;
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  // Returns true if the value was persisted. A secret is written to GM storage only;
  // if GM storage is missing we return false (caller surfaces it) rather than writing
  // the secret to page-readable localStorage.
  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === "function") {
        GM_setValue(key, value);
        writePdaPref(key, value);
        return true;
      }
    } catch {
      /* ignore */
    }
    if (SECRET_KEYS.has(key)) return false;
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  // One-time migration: if a previous version stashed a secret in page localStorage,
  // move it into GM storage and scrub it from the page as soon as GM storage exists.
  function migrateSecretsFromLocalStorage() {
    if (!hasGmStorage()) return;
    for (const key of SECRET_KEYS) {
      let raw;
      try {
        raw = localStorage.getItem(key);
      } catch {
        continue;
      }
      if (raw == null) continue;
      try {
        const existing = GM_getValue(key, "");
        if (!existing) GM_setValue(key, JSON.parse(raw));
        localStorage.removeItem(key);
      } catch {
        /* ignore a malformed legacy value */
      }
    }
  }

  function readString(key, fallback = "") {
    const value = gmGet(key, fallback);
    return typeof value === "string" ? value : fallback;
  }

  function readBool(key, fallback) {
    const value = gmGet(key, fallback);
    return typeof value === "boolean" ? value : fallback;
  }

  function readIdList(key) {
    const value = gmGet(key, []);
    return Array.isArray(value) ? value.map(Number).filter((n) => Number.isFinite(n)) : [];
  }

  // Read a persisted two-number record. The panel position, the panel size and the
  // launcher position each had their own byte-identical copy of this.
  function readPair(key, a, b) {
    const value = gmGet(key, null);
    if (!value || typeof value !== "object") return null;
    const av = Number(value[a]);
    const bv = Number(value[b]);
    if (!Number.isFinite(av) || !Number.isFinite(bv)) return null;
    return { [a]: av, [b]: bv };
  }

  function readPosition() {
    return readPair(STORE.position, "left", "top");
  }

  function clampPosition(left, top, width = 260, height = 120) {
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);
    return {
      left: Math.min(Math.max(margin, left), maxLeft),
      top: Math.min(Math.max(margin, top), maxTop),
    };
  }

  function applyPanelPosition(box) {
    const position = readPosition();
    if (!position) return;
    const rect = box.getBoundingClientRect();
    const next = clampPosition(position.left, position.top, rect.width || 260, rect.height || 120);
    box.style.left = `${next.left}px`;
    box.style.top = `${next.top}px`;
    box.style.right = "auto";
    box.style.bottom = "auto";
  }

  function savePanelPosition(box) {
    const rect = box.getBoundingClientRect();
    const next = clampPosition(rect.left, rect.top, rect.width, rect.height);
    gmSet(STORE.position, next);
  }

  const MIN_PANEL_W = 240;
  const MIN_PANEL_H = 150;

  function readSize() {
    return readPair(STORE.size, "width", "height");
  }

  // Keep a user-chosen panel size inside the viewport (and above a usable floor),
  // so a resize saved on a big screen doesn't overflow a small PDA one on reload.
  function clampSize(width, height) {
    const margin = 16;
    const maxW = Math.max(MIN_PANEL_W, window.innerWidth - margin);
    const maxH = Math.max(MIN_PANEL_H, window.innerHeight - margin);
    return {
      width: Math.min(Math.max(MIN_PANEL_W, Math.round(width)), maxW),
      height: Math.min(Math.max(MIN_PANEL_H, Math.round(height)), maxH),
    };
  }

  function applyPanelSize(box) {
    const size = readSize();
    if (!size) return;
    const next = clampSize(size.width, size.height);
    box.style.width = `${next.width}px`;
    box.style.height = `${next.height}px`;
    // An explicit height replaces the CSS max-height cap; the body scrolls inside.
    box.style.maxHeight = "none";
  }

  function savePanelSize(box) {
    const rect = box.getBoundingClientRect();
    const next = clampSize(rect.width, rect.height);
    gmSet(STORE.size, next);
  }

  const LAUNCHER_W = 46;
  const LAUNCHER_H = 38;

  function readLauncherPosition() {
    return readPair(STORE.launcherPos, "left", "top");
  }

  function applyLauncherPosition(launcher) {
    const pos = readLauncherPosition();
    if (!pos) return;
    const next = clampPosition(pos.left, pos.top, LAUNCHER_W, LAUNCHER_H);
    launcher.style.left = `${next.left}px`;
    launcher.style.top = `${next.top}px`;
    launcher.style.right = "auto";
    launcher.style.bottom = "auto";
  }

  function saveLauncherPosition(launcher) {
    const rect = launcher.getBoundingClientRect();
    const next = clampPosition(rect.left, rect.top, rect.width || LAUNCHER_W, rect.height || LAUNCHER_H);
    gmSet(STORE.launcherPos, next);
  }

  function pdaApiKey() {
    return PDA_API_KEY && !PDA_API_KEY.includes("###") ? PDA_API_KEY.trim() : "";
  }

  // Torn PDA keeps the Overseer session between pages (v0.32.1). PDA's GM storage does
  // not survive a page load, so the session minted on one Torn page was gone on the next
  // and the script signed in again on EVERY page (~3,600 sign-ins a day from one faction,
  // 2026-10-31). In PDA only, the session token is mirrored to page localStorage. Never the
  // Torn key — PDA injects that fresh each load. The token is identity-only (the site keeps
  // no key), Overseer-only and lasts 12 h; the trade-off is that other scripts on torn.com
  // can read it (owner-approved 2026-11-01). It is tagged with a hash of the key it was
  // minted from, so a different PDA account never picks up someone else's session.
  const PDA_SESSION_MIRROR = "tocw_pda_session";

  function isTornPda() {
    return typeof window !== "undefined" && !!window && typeof window.PDA_httpGet === "function";
  }

  // FNV-1a, 32-bit: a tag that tells keys apart, not a secret (can't recover a 16-char key).
  function keyTag(key) {
    let h = 0x811c9dc5;
    const s = String(key || "");
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(36);
  }

  function readPdaSession(tornKey) {
    if (!isTornPda() || !tornKey) return "";
    try {
      const raw = localStorage.getItem(PDA_SESSION_MIRROR);
      if (!raw) return "";
      const m = JSON.parse(raw);
      return m && typeof m.t === "string" && m.k === keyTag(tornKey) ? m.t.trim() : "";
    } catch {
      return "";
    }
  }

  function writePdaSession(token, tornKey) {
    if (!isTornPda()) return;
    try {
      if (token && tornKey) localStorage.setItem(PDA_SESSION_MIRROR, JSON.stringify({ t: token, k: keyTag(tornKey) }));
      else localStorage.removeItem(PDA_SESSION_MIRROR);
    } catch {
      /* storage unavailable — the script just signs in again, as before */
    }
  }

  // Every write of the session token goes through here so the PDA mirror stays in step.
  function saveSessionToken(token) {
    const value = String(token || "").trim();
    const ok = gmSet(STORE.sessionToken, value);
    writePdaSession(value, settings().tornKey);
    return ok;
  }

  function settings() {
    const functionsUrl = readString(STORE.functionsUrl).trim() || DEFAULT_FUNCTIONS_URL;
    const anonKey = readString(STORE.anonKey).trim() || DEFAULT_ANON_KEY;
    const tornKey = readString(STORE.tornKey).trim() || pdaApiKey();
    return {
      tornKey,
      functionsUrl,
      anonKey,
      sessionToken: readString(STORE.sessionToken).trim() || readPdaSession(tornKey),
      signupToken: readString(STORE.signupToken).trim(),
    };
  }

  // Pull a token out of a pasted signup LINK or a raw token (Settings → paste a link).
  function extractSignupToken(input) {
    const s = String(input || "").trim();
    if (!s) return "";
    const m = s.match(/\/chain\/e\/([^/?#]+)/);
    let token = m ? m[1] : s;
    try {
      token = decodeURIComponent(token);
    } catch {
      /* keep raw */
    }
    return String(token).trim().slice(0, 128);
  }

  function getSignupIdentity() {
    const value = gmGet(STORE.signupIdentity, null);
    return value && typeof value === "object" ? value : null;
  }

  // Which surface the panel shows. A captured signup link drives WHICH event, so it
  // wins (token mode): viewing is open, and signing up authenticates with the key
  // (session) to record a VERIFIED, faction-checked claim for that event. Without a
  // link, a session shows the faction's current event (session mode, full manager
  // controls). Managers who captured a link can Clear it in Settings to get those
  // controls back. Nothing configured yet -> none.
  function panelMode() {
    const cfg = settings();
    if (cfg.signupToken) return "token";
    if (cfg.sessionToken) return "session";
    return "none";
  }

  // Returns true if the secrets (key + session) were persisted; false means GM
  // storage is unavailable and they were deliberately NOT written to the page.
  function saveSettings(next) {
    const pda = pdaApiKey();
    let tornKey = (next.tornKey || "").trim();
    // Never persist the PDA-injected key — TornPDA provides it fresh each load.
    if (pda && tornKey === pda) tornKey = "";
    const okKey = gmSet(STORE.tornKey, tornKey);
    gmSet(STORE.functionsUrl, (next.functionsUrl || DEFAULT_FUNCTIONS_URL).trim());
    gmSet(STORE.anonKey, (next.anonKey || DEFAULT_ANON_KEY).trim());
    const okSession = saveSessionToken(next.sessionToken);
    return okKey && okSession;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  // Semantic-ish version compare (dot-separated integers). -1 if a<b, 0 eq, 1 a>b.
  function compareVersions(a, b) {
    const pa = String(a || "0").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0").split(".").map((n) => parseInt(n, 10) || 0);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i += 1) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d !== 0) return d < 0 ? -1 : 1;
    }
    return 0;
  }

  // The min/latest_script_version handshake the backend advertises in its get
  // response: too old -> the site may reject/misbehave, so lock actions; a newer
  // latest -> a non-blocking "update available" nudge.
  function scriptVersionState() {
    const w = state.watch || {};
    const min = typeof w.min_script_version === "string" ? w.min_script_version : null;
    const latest = typeof w.latest_script_version === "string" ? w.latest_script_version : null;
    return {
      tooOld: min ? compareVersions(VERSION, min) < 0 : false,
      updateAvailable: latest ? compareVersions(VERSION, latest) < 0 : false,
      latest,
    };
  }

  function httpError(message, status) {
    const err = new Error(message);
    err.status = status;
    return err;
  }

  function parseHttpJson(status, responseText, url) {
    let parsed = null;
    try {
      parsed = responseText ? JSON.parse(responseText) : null;
    } catch {
      throw httpError(`Non-JSON response from ${url}`, status);
    }
    if (status < 200 || status >= 300) {
      const msg =
        parsed && typeof parsed === "object" && typeof parsed.error === "string"
          ? parsed.error
          : `Request failed (${status})`;
      throw httpError(msg, status);
    }
    return parsed;
  }

  // --- Exact response freshness ------------------------------------------------------
  // A cached response states how stale it is — we were simply throwing the headers away.
  //
  //   Age:  seconds this response has sat in a cache. Exact, and independent of the
  //         member's own clock. This is the signal that makes the countdown exact.
  //   Date: the server's generation time. Usable too, but it has to have the local clock
  //         offset removed first (see clockOffsetMs).
  //
  // Either one converts Torn's relative `timeout` into an absolute deadline, which is what
  // lets a countdown stay correct to the second between polls instead of merely bounded.
  function parseResponseMeta(rawHeaders) {
    const out = { ageSec: null, serverNowMs: null };
    const text = String(rawHeaders || "");
    if (!text) return out;
    const age = text.match(/^\s*age:\s*(\d+)\s*$/im);
    if (age) {
      const n = Number(age[1]);
      if (Number.isFinite(n) && n >= 0 && n < 3600) out.ageSec = n;
    }
    const date = text.match(/^\s*date:\s*(.+)$/im);
    if (date) {
      const ms = Date.parse(date[1].trim());
      if (Number.isFinite(ms)) out.serverNowMs = ms;
    }
    return out;
  }

  // --- Torn's clock vs the member's ----------------------------------------------------
  // `end` is an absolute instant on TORN's clock, so comparing it against Date.now() is
  // only valid once the member's clock skew is removed — phones drift, and a naive
  // (end − now) on a clock that is 47s fast reports 47s less than there really is, firing
  // the drop alarm after the chain has already died.
  //
  // The offset comes free from the same response: (end − timeout) is Torn's generation
  // time, so (local receipt − that) is skew + network latency + any cache age. Taking the
  // MINIMUM across recent samples filters the latency and cache age away — they are only
  // ever additive — leaving the skew. A short ring buffer rather than an all-time minimum,
  // so that a phone whose clock gets corrected mid-session re-converges instead of being
  // pinned to an offset that is no longer true.
  const CLOCK_SAMPLES = 20;
  const clockOffsets = [];
  function noteServerClock(endUnix, timeoutSec, localRecvSec) {
    if (!(endUnix > 0) || !(timeoutSec > 0)) return;
    const offset = localRecvSec - (endUnix - timeoutSec);
    if (!Number.isFinite(offset) || Math.abs(offset) > 86400) return; // implausible
    clockOffsets.push(offset);
    if (clockOffsets.length > CLOCK_SAMPLES) clockOffsets.shift();
  }
  function serverClockOffsetSec() {
    return clockOffsets.length ? Math.min(...clockOffsets) : null;
  }
  // Test-only: the ring is module state shared by every caller, so a unit test measuring
  // skew has to start from empty. Unused by the userscript itself.
  function resetClockSamplesForTests() {
    clockOffsets.length = 0;
    endTracks = null;
    lastSeenCurrent = null;
    lastSeenEnd = null;
    endWatchChainId = null;
  }

  // --- Is `end` the live drop deadline, or just chainStart + 300? -----------------------
  // A live sample looked conclusive: current 1, start …543, end …843, timeout 33, and
  // 267 elapsed + 33 remaining = exactly 300. But with ONE hit the last hit IS the chain
  // start, so `end = start + 300` and `end = lastHit + 300` are the same number — the
  // sample cannot separate them.
  //
  // Nor can arithmetic, and this is the trap: the clock offset is itself derived from
  // (end − timeout), so checking (end − timeout) against it is circular and returns zero
  // by construction. It would have accepted a half-hour-stale `end` on the first poll.
  //
  // The only honest test is behavioural. When a hit lands, `current` rises. If `end` moves
  // with it, `end` tracks the last hit and IS the deadline. Until that is actually
  // observed, the anchored countdown is used — which is exact anyway while the endpoint
  // answers live, so waiting for evidence costs nothing.
  let endTracks = null; // null = not yet observed, true/false = observed
  let lastSeenCurrent = null;
  let lastSeenEnd = null;
  let endWatchChainId = null;

  function noteEndBehaviour(chainId, current, endUnix) {
    if (!Number.isFinite(current) || !(endUnix > 0)) return;
    // Never compare across two different chains — a new chain moves both at once.
    if (chainId !== endWatchChainId) {
      endWatchChainId = chainId;
      lastSeenCurrent = current;
      lastSeenEnd = endUnix;
      return;
    }
    if (lastSeenCurrent != null && current > lastSeenCurrent) {
      // A hit landed between these two reads: did the deadline move out with it?
      const was = endTracks;
      endTracks = endUnix > lastSeenEnd;
      // A title tooltip needs a mouse, so it is unreachable on PDA and hidden while the
      // panel is collapsed. Log the answer once per change so it can be read off the
      // console instead of hunted for in the UI.
      if (endTracks !== was) {
        console.info(
          `[Torn Overseer Chain Watch] chain.end ${endTracks ? "TRACKS the last hit — using it as the drop deadline" : "did NOT move on a hit — ignoring it"}`,
          { chainId, current, end: endUnix, previousEnd: lastSeenEnd },
        );
      }
    }
    lastSeenCurrent = current;
    lastSeenEnd = endUnix;
  }

  // Running minimum of (local receipt − server Date). That minimum converges to the
  // member's clock skew plus the best-case network latency, both of which are constant
  // offsets — so subtracting it leaves the part that actually varies: cache staleness.
  // Clock-skew immune without needing the member's clock to be right.
  let clockOffsetMs = null;
  function stalenessFromMeta(meta, receivedAtMs) {
    if (!meta) return null;
    if (meta.ageSec != null) return { sec: meta.ageSec, source: "age" };
    if (meta.serverNowMs != null) {
      const delta = receivedAtMs - meta.serverNowMs;
      if (clockOffsetMs == null || delta < clockOffsetMs) clockOffsetMs = delta;
      // The Date header has 1-second resolution, so this is accurate to about a second.
      return { sec: Math.max(0, (delta - clockOffsetMs) / 1000), source: "date" };
    }
    return null;
  }

  async function requestJsonWithTornPda(url, options = {}) {
    const method = options.method || "GET";
    const headers = options.headers || {};
    const data = options.body == null ? undefined : JSON.stringify(options.body);
    const post = window.PDA_httpPost;
    const get = window.PDA_httpGet;
    const res = method === "POST"
      ? await post(url, headers, data || "")
      : await get(url, headers);
    const status = Number(res?.status ?? res?.statusCode ?? 200);
    const responseText = String(res?.responseText ?? res?.body ?? res ?? "");
    // PDA's bridge may or may not surface headers, and spells it differently from GM.
    // Try what's plausible and degrade quietly — a missing header just means we fall back
    // to the bounded estimate rather than the exact one.
    if (typeof options.onMeta === "function") {
      const raw = res?.responseHeaders ?? res?.headers ?? res?.allResponseHeaders ?? "";
      options.onMeta(parseResponseMeta(typeof raw === "string" ? raw : headerObjectToText(raw)), Date.now());
    }
    return parseHttpJson(status, responseText, url);
  }

  // PDA may hand headers back as an object rather than the raw header block.
  function headerObjectToText(obj) {
    if (!obj || typeof obj !== "object") return "";
    try {
      return Object.entries(obj).map(([k, v]) => `${k}: ${v}`).join("\n");
    } catch {
      return "";
    }
  }

  function requestJson(url, options = {}) {
    if (
      typeof window.PDA_httpGet === "function" &&
      ((options.method || "GET") === "GET" || typeof window.PDA_httpPost === "function")
    ) {
      return requestJsonWithTornPda(url, options);
    }
    // No page-context fetch fallback: every API/session call must go through the
    // userscript manager (GM_xmlhttpRequest) or Torn PDA, so the Torn key and session
    // token are never exposed to torn.com's own page scripts.
    if (typeof GM_xmlhttpRequest !== "function") {
      return Promise.reject(
        new Error("This script needs Tampermonkey (or Torn PDA) — the browser's own fetch is never used for API or session calls, to keep your Torn key and session private."),
      );
    }

    const method = options.method || "GET";
    const headers = options.headers || {};
    const data = options.body == null ? undefined : JSON.stringify(options.body);
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data,
        timeout: options.timeout || 25000,
        onload: (res) => {
          try {
            if (typeof options.onMeta === "function") {
              options.onMeta(parseResponseMeta(res.responseHeaders), Date.now());
            }
            resolve(parseHttpJson(res.status, res.responseText, url));
          } catch (error) {
            reject(error);
          }
        },
        onerror: () => reject(new Error(`Network error calling ${url}`)),
        ontimeout: () => reject(new Error(`Timed out calling ${url}`)),
      });
    });
  }

  async function callFunction(slug, body = {}, opts = {}) {
    const cfg = settings();
    if (!cfg.functionsUrl || !cfg.anonKey || !cfg.sessionToken) {
      throw new Error("Connect the site session in Settings.");
    }
    try {
      return await requestJson(`${cfg.functionsUrl.replace(/\/+$/, "")}/${slug}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: cfg.anonKey,
          Authorization: `Bearer ${cfg.anonKey}`,
          "X-Session-Token": cfg.sessionToken,
        },
        body,
      });
    } catch (error) {
      // Session expired or was invalidated → transparently re-mint it from the stored
      // Torn key once (sliding renewal), then retry. Needs a Torn key to reconnect.
      if (error && error.status === 401 && !opts.retried && cfg.tornKey) {
        await connectSiteFromTornKey();
        return callFunction(slug, body, { retried: true });
      }
      throw error;
    }
  }

  // Public chain-signup capability API — header-less (Content-Type only), token in the
  // body, NO session or Torn key. This is the anon token-mode path.
  // Public chain-signup call. Viewing is header-less (anonymous). For a claim/release
  // the caller passes a sessionToken -> we add X-Session-Token so the backend records
  // a VERIFIED, faction-checked member claim (never anonymous free-text from here).
  async function callSignup(action, extra = {}, sessionToken) {
    const cfg = settings();
    const token = cfg.signupToken;
    if (!token) throw new Error("No signup link captured yet.");
    const base = (cfg.functionsUrl || DEFAULT_FUNCTIONS_URL).replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    if (sessionToken) headers["X-Session-Token"] = sessionToken;
    return requestJson(`${base}/chain-signup`, {
      method: "POST",
      headers,
      body: { action, token, ...extra },
    });
  }

  // The session (from the Torn key) is what verifies a signup. Return it, minting one
  // from the stored/PDA key on demand; if there's no key, tell the member to add one.
  async function ensureVerifiedSession() {
    const cfg = settings();
    if (cfg.sessionToken) return cfg.sessionToken;
    if (!cfg.tornKey) {
      throw new Error("Add your Torn API key in Settings to sign up — it verifies you're in the faction.");
    }
    return await connectSiteFromTornKey();
  }

  async function connectSiteFromTornKey() {
    const cfg = settings();
    if (!cfg.tornKey) throw new Error("Add your Torn API key first.");
    if (!cfg.functionsUrl || !cfg.anonKey) throw new Error("The script backend is not configured.");
    // persist:false — identity-only. The site validates the key against Torn to confirm
    // who we are + our faction, but stores NO copy of the key (the key lives only here, in
    // GM storage, for the zero-lag direct-to-Torn calls). The session it mints lasts ~12h;
    // when it lapses, callFunction's 401 path re-mints from the stored key, re-checking the
    // faction at Torn each time.
    const res = await requestJson(`${cfg.functionsUrl.replace(/\/+$/, "")}/connect-torn-key`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: cfg.anonKey,
        Authorization: `Bearer ${cfg.anonKey}`,
      },
      body: { apiKey: cfg.tornKey, persist: false },
    });
    if (!res || typeof res.sessionToken !== "string") {
      throw new Error("The site did not return a session token.");
    }
    saveSessionToken(res.sessionToken);
    // Remember who the key belongs to (returned by connect-torn-key) so token mode
    // can show "signed in as X" and know which slots are yours — no Torn call needed.
    if (res.player && res.player.id != null) {
      gmSet(STORE.signupIdentity, { id: Number(res.player.id), name: res.player.name || `ID ${res.player.id}` });
    }
    return res.sessionToken;
  }

  // The live_chain block the Overseer backend serves on BOTH the session and the
  // token payloads (identical shape). Convert it to the panel's chain shape,
  // anchoring the countdown to when the SERVER cached it so the timer stays honest
  // without a Torn key of our own.
  function serverLiveChain(res) {
    const lc = res && res.live_chain && res.live_chain.chain;
    if (!lc || typeof lc !== "object") return null;
    const current = num(lc.current) ?? 0;
    const timeout = num(lc.timeout) ?? 0;
    const cachedAt = res.live_chain.fetched_at ? new Date(res.live_chain.fetched_at).getTime() : NaN;
    return {
      active: current > 0 && timeout > 0,
      current,
      max: num(lc.max) ?? 0,
      timeout,
      modifier: num(lc.modifier) ?? 0,
      cooldown: num(lc.cooldown) ?? 0,
      // Carry the chain start through when the backend sends it, so the leaderboard stays
      // windowed to THIS chain on the cache fallback too (without it the window silently
      // widened to a rolling 4h and mixed in the previous chain's hits).
      start: num(lc.start) ?? 0,
      // The backend block carries no absolute drop instant, so the countdown falls back to
      // the timeout anchored at the server's cache time.
      deadlineLocalMs: null,
      fetchedAt: Number.isFinite(cachedAt) ? cachedAt : Date.now(),
    };
  }

  // The hit leaderboard the backend serves (from the attack_outgoing buffer) on
  // both payloads. It arrives already aggregated + sorted, so the panel just adopts
  // it — no Torn key, no client-side attack parsing. Null (best-effort failure) or a
  // between-chains empty list both render as "no data yet".
  function serverLeaderboard(res) {
    const block = res && res.leaderboard;
    if (!block || typeof block !== "object") {
      return { leaderboard: [], last: null, error: "No leaderboard data yet." };
    }
    const rows = Array.isArray(block.leaderboard) ? block.leaderboard : [];
    const leaderboard = rows.map((r) => ({
      playerId: num(r?.player_id) ?? null,
      name: String(r?.name ?? (r?.player_id != null ? `ID ${r.player_id}` : "Unknown")),
      hits: num(r?.hits) ?? 0,
      respect: num(r?.respect) ?? 0,
      avg: num(r?.avg) ?? 0,
    }));
    const l = block.last;
    const ts = l && typeof l === "object" ? num(l.timestamp) : null;
    const last = ts != null && ts > 0
      ? { attackerId: num(l.attackerId ?? l.player_id) ?? null, attackerName: String(l.attackerName ?? "?"), defenderName: String(l.defenderName ?? "target"), timestamp: ts }
      : null;
    return { leaderboard, last, error: null };
  }

  // --- Direct-from-Torn live data (member key, zero-lag) -----------------------
  // These go STRAIGHT to Torn via the userscript manager / PDA (never a page fetch),
  // so the key stays private but the chain HUD + leaderboard match torn.com with no
  // backend cache lag. The Overseer backend remains the fallback (see refreshAll).

  // WO-230: one pause both Overseer scripts obey. Torn allows 100 requests a minute per
  // ACCOUNT, so when either script is told "too many requests" (error 5) both must ease off;
  // before this, one backed off while the other kept asking. Torn's own origin storage, so
  // every tab sees it. Only a time is stored. Same key and rules in both scripts.
  const TORN_PAUSE_KEY = "ovs_torn_pause_until";
  const TORN_PAUSE_MS = 60_000;
  /** Milliseconds left of the pause. A time further off than one pause is junk, not a wait. */
  function tornPauseLeft(until, nowMs) {
    const left = Number(until) - nowMs;
    return Number.isFinite(left) && left > 0 && left <= TORN_PAUSE_MS ? left : 0;
  }
  function tornPausedFor() {
    try { return tornPauseLeft(localStorage.getItem(TORN_PAUSE_KEY), Date.now()); } catch { return 0; }
  }
  function startTornPause() {
    if (tornPausedFor() > 0) return; // already waiting: never push it back
    try { localStorage.setItem(TORN_PAUSE_KEY, String(Date.now() + TORN_PAUSE_MS)); } catch { /* storage off */ }
  }
  /**
   * One Torn read. The LIVE CHAIN read passes `duringPause`: it keeps its own slowdown
   * (TORN_BACKOFF_MS) instead, because the drop alarm is only as good as the last read.
   */
  async function tornRead(url, opts = {}) {
    if (!opts.duringPause && tornPausedFor() > 0) {
      throw tornApiError({ code: 5, error: "Too many requests: waiting a minute for Torn's limit." });
    }
    const data = await requestJson(url, opts.onMeta ? { onMeta: opts.onMeta } : {});
    if (data && typeof data === "object" && data.error) {
      const error = tornApiError(data.error);
      if (error.rateLimited) startTornPause();
      throw error;
    }
    return data;
  }

  async function tornFetch(path, opts = {}) {
    const cfg = settings();
    if (!cfg.tornKey) throw new Error("Add a Torn API key in Settings.");
    const url = new URL(`https://api.torn.com/v2${path.startsWith("/") ? path : `/${path}`}`);
    url.searchParams.set("key", cfg.tornKey);
    url.searchParams.set("comment", COMMENT);
    return tornRead(url.toString(), opts);
  }

  // Torn signals its own failures in a 200 body. Code 5 is "too many requests" — worth
  // tagging, because the panel's own 3s poll is the usual cause and the fix (back off,
  // close spare torn.com windows) is different from a key/permission problem.
  function tornApiError(err) {
    const code = num(err?.code);
    const error = new Error(err?.error || `Torn API error ${code ?? ""}`.trim());
    error.tornCode = code;
    error.rateLimited = code === 5;
    return error;
  }

  async function tornLegacyFaction(selections) {
    const cfg = settings();
    if (!cfg.tornKey) throw new Error("Add a Torn API key in Settings.");
    const url = new URL("https://api.torn.com/faction/");
    url.searchParams.set("selections", selections);
    url.searchParams.set("key", cfg.tornKey);
    url.searchParams.set("comment", COMMENT);
    return tornRead(url.toString());
  }

  // An attack only extends a chain if Torn counted it. The attacks feed carries `chain`
  // (the chain number this hit made, 0 when it made none) and `result`. Losses, escapes,
  // stalemates and assists never extend a chain, so treating every row as a hit inflated
  // both the leaderboard and "your hits".
  //
  // Only skips on POSITIVE evidence: an absent `chain` field with an unrecognised result
  // is still counted, so a shape change can't silently empty the board.
  const NON_CHAIN_RESULTS = new Set(["Lost", "Stalemate", "Escape", "Assist", "Interrupted", "Timeout"]);
  function countedTowardChain(row) {
    const chainNo = num(row?.chain);
    if (chainNo != null) return chainNo > 0;
    const result = typeof row?.result === "string" ? row.result : "";
    return !NON_CHAIN_RESULTS.has(result);
  }

  function asRows(value) {
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object") return Object.values(value);
    return [];
  }

  // Torn /v2/faction/chain -> the panel's chain shape, stamped with the moment WE got
  // the response so the local drop-timer countdown stays honest between polls.
  function parseChain(raw, freshness) {
    const c = raw?.chain || raw || {};
    const current = num(c.current) ?? 0;
    const rawTimeout = num(c.timeout) ?? 0;
    // Subtract the response's own measured staleness, so `timeout` describes NOW rather
    // than whenever the cache generated it. Without this the countdown always ran late
    // (reporting more time than there was) by however long the response had been cached.
    const stale = freshness && Number.isFinite(freshness.sec) ? Math.max(0, freshness.sec) : 0;
    const timeout = rawTimeout > 0 ? Math.max(0, rawTimeout - stale) : 0;
    // `timeout` is seconds remaining AS OF THE INSTANT TORN GENERATED THE RESPONSE — which
    // is exactly why a cached response runs late. `end` is absolute unix seconds. So if
    // `end` is that same instant expressed absolutely, then:
    //
    //     end − timeout  ==  the moment Torn generated this response
    //
    // That single subtraction does two jobs at once. It VALIDATES the interpretation (the
    // result has to land a plausible moment ago), and it yields the exact staleness — from
    // the body, needing no `Age` or `Date` header, which matters because PDA's bridge may
    // not expose headers at all. Requiring the difference to land in a just-now window is
    // also a far stronger guard than asking whether `end` merely looks near-future: a
    // stale `end` from a previous chain, or an `end` meaning something else entirely,
    // won't line up with `timeout` by coincidence.
    const endUnix = num(c.end) ?? 0;
    const chainId = num(c.id) ?? 0;
    const nowSec = Date.now() / 1000;
    noteEndBehaviour(chainId, current, endUnix);
    noteServerClock(endUnix, rawTimeout, nowSec);
    const offset = serverClockOffsetSec();
    const genUnix = endUnix > 0 && rawTimeout > 0 ? endUnix - rawTimeout : 0;
    // Age of this response, on a common clock: how far its generation time sits behind
    // now, once the member's skew is taken out. Near zero for an uncached endpoint.
    const genAge = genUnix > 0 && offset != null ? nowSec - offset - genUnix : null;
    // `end` is used ONLY once it has been seen to move with a landed hit. The genAge
    // range stays as a secondary sanity check, but it is not what makes this safe —
    // noteEndBehaviour is.
    const endUsable = endTracks === true && genAge != null && genAge >= -5 && genAge <= 180;
    // The drop instant expressed on the MEMBER's clock, so the per-second countdown can
    // just subtract Date.now() forever — no re-anchoring, no drift, nothing to go stale.
    const deadlineLocalMs = endUsable ? (endUnix + offset) * 1000 : null;
    return {
      active: current > 0 && rawTimeout > 0,
      current,
      // Torn's own identifier for THIS chain run. An exact identity signal, which beats
      // inferring "is this still the same chain?" from the hit count going up or down.
      id: num(c.id) ?? 0,
      max: num(c.maximum ?? c.max) ?? 0,
      timeout: deadlineLocalMs != null ? Math.max(0, Math.round((deadlineLocalMs - Date.now()) / 1000)) : timeout,
      deadlineLocalMs,
      modifier: num(c.modifier) ?? 0,
      cooldown: num(c.cooldown) ?? 0,
      start: num(c.start) ?? 0, // unix seconds the chain began — windows the leaderboard
      end: endUnix,
      fetchedAt: Date.now(),
      // Which mechanism gave us this countdown, best first — surfaced in the UI so a
      // member (and we) can tell at a glance whether it's exact or merely bounded.
      timeSource: endUsable ? "chain.end" : freshness?.source || "uncorrected",
      endTracks,
      // How long this response had been cached. Derived from (end − timeout) when that
      // checks out, otherwise measured from the headers. Reported in the UI either way.
      staleSec: endUsable ? Math.max(0, genAge) : stale,
    };
  }

  // Torn /faction?selections=attacks -> the same aggregated leaderboard shape the
  // backend serves, built client-side from the last ~100 attacks (needs faction API
  // access; a 403/access error surfaces as an error and we fall back to the backend).
  // Windowed to THIS chain (windowStartSec) and filtered to faction members (rosterIds)
  // so it matches the live chain — not last-100-attacks that include the previous chain
  // and incoming enemy hits. Also computes a recent hit PACE (per-minute) over the
  // sampled window: your own, the whole faction, and the per-hitter average.
  function parseAttacks(raw, viewerId, windowStartSec, rosterIds) {
    const rows = asRows(raw?.attacks ?? raw);
    const byId = new Map();
    // Unix seconds of each member's most recent counted hit. A plain object, both because
    // it rides the cross-tab snapshot through JSON and because it's read by id. This is the
    // strongest online signal the panel has: somebody who just landed a hit is at their
    // keyboard, whatever a roster snapshot from minutes ago says about them.
    const hitAt = {};
    let last = null;
    let total = 0;
    let yourHits = 0;
    let minTs = Infinity;
    let maxTs = 0;
    const yourTs = [];
    const yourResp = [];
    const vid = viewerId != null ? Number(viewerId) : null;
    const winStart = Number.isFinite(windowStartSec) && windowStartSec > 0 ? windowStartSec : 0;
    const hasRoster = rosterIds instanceof Set && rosterIds.size > 0;
    for (const row of rows) {
      const attacker = row?.attacker && typeof row.attacker === "object" ? row.attacker : {};
      const defender = row?.defender && typeof row.defender === "object" ? row.defender : {};
      const attackerId = num(row?.attacker_id ?? row?.attackerID ?? attacker.id);
      if (!attackerId || attackerId <= 0) continue; // stealthed / unknown attacker
      if (!countedTowardChain(row)) continue; // a loss/escape/assist is not a chain hit
      // Only faction members' hits (drops incoming enemy attacks); and only within the
      // current chain's window (drops the previous chain / between-chain randoms).
      if (hasRoster && !rosterIds.has(attackerId)) continue;
      const timestamp =
        num(row?.timestamp_ended ?? row?.ended ?? row?.timestamp_started ?? row?.started ?? row?.timestamp) ?? 0;
      if (winStart && timestamp > 0 && timestamp < winStart) continue;
      const attackerName = row?.attacker_name || attacker.name || `ID ${attackerId}`;
      const defenderName = row?.defender_name || defender.name || row?.target_name || "target";
      const respect = num(row?.respect_gain ?? row?.respect ?? row?.respectGain ?? row?.respect_total) ?? 0;
      const prior = byId.get(attackerId) || { playerId: attackerId, name: attackerName, hits: 0, respect: 0 };
      prior.hits += 1;
      prior.respect += respect;
      byId.set(attackerId, prior);
      total += 1;
      if (vid != null && attackerId === vid) {
        yourHits += 1;
        if (timestamp > 0) { yourTs.push(timestamp); yourResp.push(respect); }
      }
      if (timestamp > 0) {
        if (timestamp < minTs) minTs = timestamp;
        if (timestamp > maxTs) maxTs = timestamp;
        if (timestamp > (hitAt[attackerId] || 0)) hitAt[attackerId] = timestamp;
      }
      if (timestamp > 0 && (!last || timestamp > last.timestamp)) {
        last = { attackerId, attackerName, defenderName, timestamp };
      }
    }
    const leaderboard = [...byId.values()]
      .map((row) => ({ ...row, avg: row.hits > 0 ? row.respect / row.hits : 0 }))
      .sort((a, b) => b.hits - a.hits || b.respect - a.respect)
      .slice(0, 8);

    // Recent per-minute pace over the sampled window. All three figures share ONE
    // window so they're consistent: the faction rate, YOUR rate, and the rate an
    // average active hitter is managing (faction ÷ number of people who hit).
    const windowSec = maxTs > 0 && minTs < Infinity ? maxTs - minTs : 0;
    const hitters = byId.size;
    let pace = null;
    if (windowSec >= PACE_MIN_WINDOW_SEC && total >= 3) {
      const perMin = (n) => (n / windowSec) * 60;
      pace = {
        faction: perMin(total),
        you: vid != null ? perMin(yourHits) : null,
        avg: hitters > 0 ? perMin(total) / hitters : 0,
        hitters,
      };
    }
    // The attacks feed returns only the most recent ~100 attacks, so on a long chain this
    // is a RECENT WINDOW, not the whole chain. Report the count so the card can say so
    // rather than letting a 500-hit chain show a leaderboard summing to 100.
    return { leaderboard, last, error: null, counted: total, mine: { hits: yourHits, ts: yourTs, respect: yourResp }, pace, hitAt };
  }

  // --- Cross-tab coordination ----------------------------------------------------------
  // Torn's 100 req/min budget is per ACCOUNT, so it cannot be widened by handing out more
  // keys — spending less is the only lever there is. Every open torn.com window was running
  // its own poll loop, so two visible windows doubled our share of that one budget for no
  // benefit, both fetching the identical chain.
  //
  // So exactly one tab polls Torn. It takes a short lease in localStorage and publishes
  // each result there; the others read the published snapshot instead of calling the API.
  // The lease is short and the leader drops it the moment it's backgrounded, so whichever
  // window the member is actually looking at takes over within a few seconds.
  //
  // localStorage is safe HERE specifically because the chain snapshot is not a secret —
  // it's the same hit count and timer torn.com is already rendering on the page. Keys and
  // session tokens remain GM-storage-only (SECRET_KEYS); nothing sensitive is published.
  const LEADER_KEY = "tocw_poll_leader";
  const SHARED_KEY = "tocw_shared_chain";
  const LEADER_LEASE_MS = 9000;
  const SHARED_MAX_AGE_MS = 30000;
  const TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  function lsGet(key) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  function lsSet(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* private mode / quota — fall back to every tab polling for itself */
    }
  }

  // Take or renew the polling lease. Returns true when this tab should hit Torn. A hidden
  // tab never contends, so the visible window always wins within one lease period.
  function claimPollLeader() {
    if (typeof localStorage === "undefined") return true; // no coordination available
    if (document.visibilityState !== "visible") return false;
    const lease = lsGet(LEADER_KEY);
    const fresh = lease && Number.isFinite(lease.at) && Date.now() - lease.at < LEADER_LEASE_MS;
    if (fresh && lease.id !== TAB_ID) return false;
    lsSet(LEADER_KEY, { id: TAB_ID, at: Date.now() });
    return true;
  }

  function releasePollLeader() {
    const lease = lsGet(LEADER_KEY);
    if (lease && lease.id === TAB_ID) lsSet(LEADER_KEY, { id: TAB_ID, at: 0 });
  }

  function publishSharedChain() {
    if (!state.chain) return;
    lsSet(SHARED_KEY, {
      at: Date.now(),
      by: TAB_ID,
      chain: state.chain,
      attacks: state.attacks,
      roster: state.tornRoster,
      // WHEN the roster was read, not when it was published — a follower needs the real
      // age to know whether the statuses in it are still worth asserting.
      rosterAt: state.rosterAt,
    });
  }

  // The follower path: adopt what the leader last published, if it's recent enough to be
  // worth more than our own (absent) data.
  function readSharedChain() {
    const shared = lsGet(SHARED_KEY);
    if (!shared || !Number.isFinite(shared.at)) return null;
    if (Date.now() - shared.at > SHARED_MAX_AGE_MS) return null;
    if (!shared.chain || typeof shared.chain !== "object") return null;
    return shared;
  }

  // Torn /v2/faction/members -> { [id]: { name, status } }. Handles both the v2 array and
  // the legacy id-keyed object, and takes `last_action.status` (Online/Idle/Offline) which
  // is what the panel's status dot means — not `status`, which is hospital/jail/okay.
  function parseRoster(raw) {
    const rows = asRows(raw?.members ?? raw);
    const out = {};
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const id = num(row.id ?? row.player_id ?? row.user_id);
      const name = typeof row.name === "string" ? row.name.trim() : "";
      if (!id || id <= 0 || !name) continue;
      const la = row.last_action && typeof row.last_action === "object" ? row.last_action : null;
      const status = typeof la?.status === "string" ? la.status : null;
      out[id] = { name, status };
    }
    return Object.keys(out).length ? out : null;
  }

  // Window the leaderboard to the RUNNING chain, so it shows this chain's hitters and not
  // the last few hours of unrelated attacks. Between chains a rolling 4h is the only
  // sensible span. Takes the chain explicitly — reading it from state was the bug.
  function leaderboardWindowStart(chain) {
    return chain?.active && chain.start > 0
      ? chain.start
      : Math.floor(Date.now() / 1000) - 4 * 3600;
  }

  // Faction member ids, for filtering INCOMING enemy attacks out of the leaderboard. Our
  // own roster first: the backend payload's is empty for an identity-only session (25s
  // cache TTL), which made this filter a silent no-op and listed enemies as top hitters.
  function factionMemberIds() {
    const ids = new Set(
      Object.keys(state.tornRoster || {})
        .map((id) => Number(id))
        .filter((n) => Number.isFinite(n) && n > 0),
    );
    if (!ids.size) {
      for (const m of state.signup?.roster || state.watch?.roster || []) {
        const n = Number(m?.id);
        if (Number.isFinite(n) && n > 0) ids.add(n);
      }
    }
    return ids;
  }

  // Freshness bookkeeping so the heavier reads (attacks, roster, backend schedule) run on
  // their own slower cadence than the fast chain poll.
  let lastAttacksAt = 0;
  let lastScheduleAt = 0;
  // The roster's own timestamp lives in state.rosterAt, not here — it has to travel with
  // the roster to the follower tabs that adopt it.

  // A key with no session was a dead end: panelMode() returns "none", so NEITHER schedule
  // branch in refreshAll ran, nothing ever minted a session, and the panel sat telling the
  // member to go and do it by hand — forever, because nothing was actually connecting.
  //
  // Adding the key is the consent step; there's nothing further to ask. So mint the session
  // from it automatically. Throttled, because a key that Torn rejects (typo, wrong
  // permissions, not in a faction) must not turn into a connect-torn-key call every poll.
  const CONNECT_RETRY_MS = 60000;
  let lastConnectAttemptAt = 0;
  let connectError = null;

  async function ensureSessionFromKey() {
    const cfg = settings();
    if (cfg.sessionToken || !cfg.tornKey) return;
    if (lastConnectAttemptAt && Date.now() - lastConnectAttemptAt < CONNECT_RETRY_MS) return;
    lastConnectAttemptAt = Date.now();
    try {
      await connectSiteFromTornKey();
      connectError = null;
    } catch (e) {
      connectError = e.message || "Could not verify your key with the Overseer site.";
    }
  }

  // Called when a key is entered or an explicit retry is requested, so neither has to wait
  // out the throttle above.
  function retryConnectNow() {
    lastConnectAttemptAt = 0;
    connectError = null;
  }

  async function refreshAll(manual = false) {
    // Only the manual button shows a spinner — a background poll every few seconds
    // must not flicker the UI or blank a value mid-chain.
    if (manual) {
      state.loading = true;
      state.notice = null;
      render({ background: true }); // spinner only — must not disturb an open form
    }
    state.error = null;
    try {
      // Mint the session from the key BEFORE reading panelMode, so it resolves to
      // "session" on this very pass instead of sitting in "none" and skipping both
      // schedule branches. An explicit Refresh always retries, throttle or not.
      if (manual) retryConnectNow();
      await ensureSessionFromKey();
      const cfg = settings();
      const mode = panelMode();
      const now = Date.now();
      // Clear the inactive surface so a mode switch never renders stale data.
      if (mode === "token") state.watch = null;
      else state.signup = null;

      const hasKey = Boolean(cfg.tornKey);
      const wantSchedule = manual || now - lastScheduleAt >= SCHEDULE_MIN_INTERVAL;
      const wantAttacks = hasKey && (manual || now - lastAttacksAt >= ATTACKS_MIN_INTERVAL);

      const tasks = [];
      let serverRes = null;
      let scheduleErr = null;
      let tornChain = null;
      let tornAttacks = null;
      let attacksRaw = null;
      let tornChainErr = null;

      // 1) Backend schedule (event / shifts / roster) + a FALLBACK live block. Throttled
      //    so a fast live poll doesn't hammer Supabase — the schedule changes slowly.
      if (wantSchedule && mode === "session") {
        tasks.push(
          callFunction("chain-watch", { action: "get" })
            .then((res) => { serverRes = res; state.watch = res; lastScheduleAt = Date.now(); state.scheduleConfirmedAt = Date.now(); })
            .catch((e) => { scheduleErr = e; if (!state.watch) state.watch = null; }),
        );
      } else if (wantSchedule && mode === "token") {
        // Verify-to-view: the signup get now needs a session. Use the stored one, minting
        // it from the Torn key once if needed (then it's cached for later polls). A truly
        // keyless viewer gets a needs_verification stub and the panel prompts for a key.
        let st = cfg.sessionToken;
        if (!st && cfg.tornKey) {
          try { st = await ensureVerifiedSession(); } catch { st = ""; }
        }
        tasks.push(
          callSignup("get", {}, st || undefined)
            .then((res) => { serverRes = res; state.signup = res; lastScheduleAt = Date.now(); state.scheduleConfirmedAt = Date.now(); })
            .catch((e) => { scheduleErr = e; if (!state.signup) state.signup = null; }),
        );
      }

      // 2) Zero-lag live data STRAIGHT from Torn (member key). This is the primary
      //    source whenever a key is present; the backend block is only a fallback.
      //    Only the lease-holding tab actually calls Torn — see claimPollLeader.
      const isLeader = hasKey ? claimPollLeader() : false;
      if (hasKey && !isLeader) {
        // A follower: take the leader's published snapshot rather than spending another
        // slice of the shared 100/min budget on the identical request.
        const shared = readSharedChain();
        if (shared) {
          state.chain = shared.chain;
          if (shared.attacks) state.attacks = shared.attacks;
          if (shared.roster) {
            // Names AND online status, with the age the leader read them at — not the age
            // of the publish, and not "unknown", either of which would have this tab either
            // over- or under-trusting statuses it did nothing wrong to obtain.
            state.tornRoster = shared.roster;
            state.rosterAt = num(shared.rosterAt) ?? shared.at;
          }
          state.liveSource = "torn";
          state.tornFailCount = 0;
          state.chainConfirmedAt = shared.at;
          state.chainStaleError = null;
        }
      }
      if (hasKey && isLeader) {
        let chainFreshness = null;
        tasks.push(
          tornFetch("/faction/chain", {
            duringPause: true,
            onMeta: (meta, receivedAt) => { chainFreshness = stalenessFromMeta(meta, receivedAt); },
          })
            .then((raw) => { tornChain = parseChain(raw, chainFreshness); })
            .catch((e) => { tornChainErr = e; }),
        );
        // Names + online status, resolved from our own key because the backend's
        // identity-only session usually can't (see ROSTER_MIN_INTERVAL). Steps up while a
        // chain is live or the viewer is on watch, because that's when the panel actually
        // makes claims off the online flags; names alone would never need it.
        const rosterEvery = state.chain?.active || viewerShiftStatus().active
          ? ROSTER_LIVE_INTERVAL
          : ROSTER_MIN_INTERVAL;
        if (manual || state.rosterAt == null || now - state.rosterAt >= rosterEvery) {
          tasks.push(
            tornFetch("/faction/members")
              .then((raw) => {
                const roster = parseRoster(raw);
                if (roster) { state.tornRoster = roster; state.rosterAt = Date.now(); }
              })
              .catch(() => { /* no faction access — fall back to whatever names the payload has */ }),
          );
        }
        if (wantAttacks) {
          tasks.push(
            // Only the RAW response here. Parsing needs the chain's start and the roster,
            // and both are resolved by requests still in flight — see the parse below.
            tornLegacyFaction("attacks")
              .then((raw) => { attacksRaw = raw; lastAttacksAt = Date.now(); })
              .catch(() => { /* no faction API access etc. — fall back to the backend block */ }),
          );
        }
      }

      await Promise.all(tasks);

      // Resolve the live chain HUD: direct Torn wins; else the backend cache; else keep
      // the last value (never blank a live timer on one failed poll).
      if (tornChain) {
        // Torn caches /faction/chain, so consecutive polls can return the SAME timeout.
        // Keep the previous anchor when the data hasn't moved, or the countdown jumps back
        // to the start each poll; re-anchor only when timeout/current actually changed.
        const prev = state.chain;
        if (
          prev && prev.active && tornChain.active &&
          prev.timeout === tornChain.timeout && prev.current === tornChain.current
        ) {
          tornChain.fetchedAt = prev.fetchedAt;
        }
        state.chain = tornChain;
        state.liveSource = "torn";
        state.tornFailCount = 0;
        state.rateLimited = false;
        state.chainConfirmedAt = Date.now();
        state.chainStaleError = null;
        publishSharedChain(); // hand it to the other windows so they need not fetch
      } else if (!hasKey || isLeader) {
        // Only count a failure when we actually attempted the fetch. A follower that
        // simply has no shared snapshot yet hasn't failed at anything.
        if (hasKey) state.tornFailCount += 1;
        if (tornChainErr?.rateLimited) state.rateLimited = true;
        const cached = serverRes ? serverLiveChain(serverRes) : null;
        if (cached) {
          state.chain = cached;
          state.liveSource = "cache";
          state.chainConfirmedAt = Date.now();
          state.chainStaleError = null;
        } else if (state.chain) {
          // Nothing fresh from either source. Keep the last snapshot on screen (one bad
          // poll must not blank a live timer) but remember WHY it wasn't confirmed —
          // render() downgrades it to STALE once it ages past CHAIN_STALE_MS rather than
          // letting a frozen hit count keep wearing the LIVE badge.
          state.chainStaleError = tornChainErr || state.chainStaleError;
        }
      }

      // NOW parse the attacks, because only now do we know which chain we are in.
      //
      // This used to happen inside the fetch, using state.chain — LAST poll's chain. On the
      // poll where a chain begins, that chain was still null, so the window fell back to a
      // rolling 4 hours and the board filled with every hit of the previous few hours: a
      // faction of "top hitters" next to a chain counter reading 2. The next poll, with
      // state.chain now populated, silently corrected it. Same staleness applied to the
      // roster on a cold start, which let enemies through.
      if (attacksRaw) {
        const rosterIds = factionMemberIds();
        tornAttacks = parseAttacks(attacksRaw, viewerId(), leaderboardWindowStart(state.chain), rosterIds);
      }

      // Resolve the leaderboard the same way (direct Torn -> backend -> keep last).
      if (tornAttacks) {
        state.attacks = tornAttacks;
      } else if (serverRes) {
        state.attacks = serverLeaderboard(serverRes);
      }

      // Fold this poll's chain reading into the cache-corrected deadline estimate (hits
      // first, so a landed hit clears the now-void bounds before the new bound lands).
      if (state.chain?.active) {
        noteChainHits(currentHitsBest());
        noteChainTimer(state.chain.timeout);
      } else {
        clearChainEstimate();
      }

      // Adopt the faction's watcher defaults (0098) from whichever payload we have.
      state.factionConfig = state.watch?.watch_config ?? state.signup?.watch_config ?? null;
      updateChainLifecycle();

      // Only surface an error when we're left with nothing to show. A failed direct
      // chain poll that still has a backend fallback (or a last value) stays quiet.
      if (mode === "none") {
        state.error = null;
      } else if (scheduleErr && !state.watch && !state.signup) {
        state.error = scheduleErr.message || "Could not load Chain Watch.";
      } else if (tornChainErr && !state.chain) {
        state.error = tornChainErr.message || "Could not load the live chain from Torn.";
      }
      // A stale-but-present chain used to stay silent (the branch above only fires with
      // NO chain at all), which is exactly how the panel drifted out of sync without
      // ever saying so. renderChainStale() now speaks for that case.
    } finally {
      state.loading = false;
      render({ background: true });
      scheduleNextRefresh();
    }
  }

  // Self-adjusting poll loop: fast while a chain is live (zero-lag), easy between
  // chains, barely ticking while hidden. refreshAll re-arms this in its finally.
  let refreshTimer = null;
  function scheduleNextRefresh() {
    clearTimeout(refreshTimer);
    // The fast poll only pays off when we can read Torn directly (a key) during a live
    // chain; keyless viewers can't beat the backend cache, so they stay on the easy pace.
    const canLive = Boolean(settings().tornKey) && Boolean(state.chain?.active);
    // Keep polling fast even while hidden IF alarms are armed on a live chain — an alarm
    // is only as accurate as the last chain fetch, so it must not go stale in a pocket.
    // Near the drop every second counts; with minutes on the clock it doesn't. The timer
    // itself keeps ticking locally (and off Torn's own chain bar when it's readable), so
    // easing off here costs no accuracy where it matters.
    const livePoll = chainRemaining() > RELAXED_ABOVE_SEC ? LIVE_POLL_RELAXED_MS : LIVE_POLL_MS;
    const base = canLive && (!state.hidden || state.alarm)
      ? livePoll
      : state.hidden ? HIDDEN_POLL_MS : IDLE_POLL_MS;
    // Back off after consecutive direct-Torn failures. Polling a rate-limited key every
    // 3s is what KEEPS it limited — the 100 req/min is per ACCOUNT, so it is shared with
    // every other window and every other script the member is running.
    const backoff = TORN_BACKOFF_MS[Math.min(state.tornFailCount, TORN_BACKOFF_MS.length - 1)];
    const delay = Math.max(base, backoff);
    refreshTimer = setTimeout(() => {
      // Poll whenever the TAB is foreground (panel hidden is fine — alarms/data still
      // need refreshing); a backgrounded tab pauses (browsers throttle it anyway).
      if (document.visibilityState === "visible") {
        void refreshAll(false); // re-arms the loop in its finally
      } else {
        scheduleNextRefresh(); // paused (tab backgrounded) — keep the loop alive
      }
    }, delay);
  }

  // torn.com renders its own chain bar, and it's the exact thing the player is looking
  // at — zero API-cache lag and zero API cost. Both layouts use a CSS-module class whose
  // prefix is stable, `chain-bar___<hash>`, which is a far better anchor than hunting for
  // a countdown and walking up looking for the word "chain":
  //
  //   desktop  <div class="chain-bar___…">   … <div class="bar-timeleft___…">4:32</div>
  //   mobile   <a   class="chain-bar___… bar-mobile___…" href="…#/war/chain">
  //                                          … <p class="bar-value___…">1 / 10</p>
  //
  // The mobile/PDA bar carries NO countdown at all — only "hits / next-bonus". So mobile
  // gets its HIT COUNT free from the DOM but still needs the API for the drop timer,
  // while desktop gets both. Each reader returns null when its element isn't there.
  //
  // Mobile DOES have a countdown in the bar's tooltip ("Chain: 1 / 10 (00:17)"), but that
  // is a floating-ui popover mounted on demand — the bar carries data-is-tooltip-opened,
  // and the node only exists while it's open. So it is not something to depend on, and we
  // never synthesise a hover to force it. It sits outside the bar, so the scoped read
  // can't see it; the global fallback below picks it up on its own whenever a member
  // happens to have it open (its <p> reads "Chain: 1 / 10 (00:17)", which satisfies the
  // ancestor-names-the-chain test). Free when it's there, never relied upon.
  // ALL chain bars, not just the first: Torn can have both the desktop and the mobile bar
  // in the DOM with one hidden by CSS, and the hidden one may not be populated. So the
  // readers try each in turn and take the first that actually yields a value.
  function chainBarNodes() {
    try {
      return document.querySelectorAll('[class*="chain-bar"]');
    } catch {
      return [];
    }
  }

  // "1 / 10" → 1. The denominator is Torn's next-bonus target, which we compute ourselves
  // (nextBonus), so only the current count is taken.
  function readSidebarChainHits() {
    try {
      for (const bar of chainBarNodes()) {
        const value = bar.querySelector('[class*="bar-value"]');
        const m = (value?.textContent || "").trim().match(/^(\d{1,7})\s*\/\s*\d{1,7}$/);
        if (!m) continue;
        const hits = Number(m[1]);
        if (Number.isInteger(hits) && hits >= 0) return hits;
      }
    } catch {
      /* DOM shape changed — fall back to the API value */
    }
    return null;
  }

  let sidebarChainNode = null;
  // "M:SS" → seconds, rejecting anything outside the chain timer's real 0–5:00 range
  // (Energy counts to 15:00, so the range alone rules the other bars out). Self-contained:
  // it never compares against our API value, which may itself be stale.
  function timerTextSeconds(el) {
    const m = (el?.textContent || "").trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    const secs = Number(m[1]) * 60 + Number(m[2]);
    return secs >= 0 && secs <= 300 ? secs : null;
  }

  // Fallback identification for a countdown found OUTSIDE a recognised chain bar: accept
  // it only if a nearby ancestor names the chain.
  function chainTimerSeconds(timer) {
    if (!timer) return null;
    const secs = timerTextSeconds(timer);
    if (secs == null) return null;
    let node = timer.parentElement;
    for (let i = 0; i < 5 && node; i += 1, node = node.parentElement) {
      const t = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (t.length > 80) break; // walked past this single bar into its neighbours
      if (/chain/i.test(t)) return secs;
    }
    return null;
  }
  // Seconds to drop, or null. Preferred path is the chain bar's OWN countdown (scoped to
  // the container, so no other bar can be mistaken for it). The old global hunt stays as a
  // fallback for any layout where the chain-bar class isn't what we expect.
  function readSidebarChainSeconds() {
    try {
      for (const bar of chainBarNodes()) {
        const secs = timerTextSeconds(bar.querySelector('[class*="timeleft"]'));
        if (secs != null) return secs;
      }
      if (sidebarChainNode && sidebarChainNode.isConnected) {
        const secs = chainTimerSeconds(sidebarChainNode);
        if (secs != null) return secs;
        sidebarChainNode = null;
      }
      for (const timer of document.querySelectorAll('[class*="timeleft"]')) {
        const secs = chainTimerSeconds(timer);
        if (secs != null) {
          sidebarChainNode = timer;
          return secs;
        }
      }
    } catch {
      sidebarChainNode = null;
    }
    return null;
  }

  // How long since the on-screen chain snapshot was last confirmed by a successful read,
  // and whether that's long enough to stop calling it live. Everything the panel shows
  // from state.chain (hit count, drop timer, bonus progress) is only as true as this.
  function chainStaleness() {
    if (!state.chain) return { ageMs: 0, stale: false };
    const at = state.chainConfirmedAt ?? state.chain.fetchedAt ?? null;
    if (at == null) return { ageMs: 0, stale: false };
    const ageMs = Date.now() - at;
    const limit = state.liveSource === "cache" ? CHAIN_STALE_CACHE_MS : CHAIN_STALE_MS;
    return { ageMs, stale: ageMs > limit };
  }

  // Torn's own chain bar is the player-visible truth, it ticks every second, and it costs
  // no API call. Once chainTimerSeconds has confidently identified it (the bar's own text
  // says "Chain", and the value is inside the chain timer's real 0–300s range) it OUTRANKS
  // our API snapshot — so re-anchor to it. This also keeps the API-derived countdown honest
  // for the moments the bar isn't readable (PDA, pages without the sidebar).
  //
  // It previously only won when it agreed with the API to within 90s, which inverted the
  // priority exactly when it mattered: once a poll failed, the API countdown ran down to
  // 00:00, the sidebar's real 4:00 was then >90s away, and the correct number on the page
  // got rejected as implausible.
  function syncChainFromSidebar() {
    if (!state.chain?.active) {
      clearChainEstimate();
      return null;
    }
    // Hits first: a reset invalidates the collected bounds, so it must be applied before
    // this tick's timer reading is folded in.
    noteChainHits(currentHitsBest());
    const dom = readSidebarChainSeconds();
    if (dom != null) {
      state.chain.timeout = dom;
      state.chain.fetchedAt = Date.now();
      state.sidebarSyncedAt = Date.now();
      noteChainTimer(dom); // exact — keeps the estimate right if the bar later disappears
    }
    // The hit count is handled differently on purpose. The timer is safe to adopt outright
    // because it's a pure countdown, but Torn's own bar may refresh more lazily than our
    // 3s API poll — adopting its hits unconditionally could drag a FRESH count backwards.
    // So it's only used to repair a snapshot we already know is stale, which is exactly
    // the case that matters (and the only chain truth mobile/PDA can offer at all).
    if (chainStaleness().stale) {
      const hits = readSidebarChainHits();
      if (hits != null && hits !== state.chain.current) {
        state.chain.current = hits;
        state.sidebarHitsSyncedAt = Date.now();
      }
    }
    return dom;
  }

  // "Did this happen recently enough to still count?" — the same shape appeared for the
  // sidebar timer, the sidebar hit count and the schedule payload.
  function isFresh(at, withinMs) {
    return at != null && Date.now() - at < withinMs;
  }

  // True while Torn's own chain bar is supplying the hit count (stale-API repair above).
  function sidebarHitsLive() {
    return isFresh(state.sidebarHitsSyncedAt, 15000);
  }

  // True while Torn's own chain bar is feeding us a live countdown. When it is, the drop
  // timer is trustworthy even if the API snapshot behind the hit count has gone stale.
  function sidebarTimerLive() {
    return isFresh(state.sidebarSyncedAt, 5000);
  }

  // Torn doesn't call it a chain until 10 hits land inside the timer — below that you're in
  // CHAIN WARM-UP, which the bar's own tooltip spells out: "Make 9 more hits within 00:17
  // to start a chain". The API reports current/timeout during warm-up exactly as it does
  // mid-chain, so the panel was badging it LIVE and calling the countdown a "drop timer" —
  // wrong on both counts, and precisely the kind of status mismatch members were reporting.
  // The hit-or-lose-it urgency is identical, so alarms and the countdown stay on as they
  // are; only the labelling changes to match what Torn is actually showing.
  const CHAIN_WARMUP_HITS = 10;
  function chainWarmup() {
    return Boolean(state.chain?.active) && state.chain.current < CHAIN_WARMUP_HITS;
  }

  // The hit count we trust most right now: the API's, or Torn's own bar if it's further
  // along (mobile/PDA has the bar but no countdown). Monotonic within a chain run, which is
  // what lets a change in it stand in for "a hit landed".
  function currentHitsBest() {
    const api = state.chain?.current ?? 0;
    const dom = readSidebarChainHits();
    return dom != null && dom > api ? dom : api;
  }

  // A landed hit resets Torn's timer, so every bound we'd collected describes a run that no
  // longer exists. Hit count moving is the unambiguous signal for that — and on mobile the
  // chain bar supplies it every second for free, so PDA detects the reset promptly even
  // while the API poll is easing off.
  function noteChainHits(hits) {
    if (!Number.isFinite(hits)) return;
    if (hits !== state.chainRunHits) {
      state.chainRunHits = hits;
      state.chainDeadline = null;
    }
  }

  // Torn caches /faction/chain, so a response's `timeout` may be several seconds old — and
  // a stale value always OVERSTATES the time left, which is the dangerous direction for a
  // drop alarm. Each observation is therefore an UPPER BOUND on the true deadline, and the
  // tightest bound is the best estimate: keep the MINIMUM across the run. Repeated cached
  // responses are self-cancelling (the same `timeout` read 3s later implies a deadline 3s
  // further out, so the minimum ignores it) and the estimate can never regress.
  //
  // What this does NOT do is beat the poll rate. Simulated against a 30s cache on every
  // phase alignment, the freshest reading available in a cycle is stale by up to just under
  // one poll interval — ~2.8s at a 3s poll, ~9.8s at 10s — and no estimator can recover
  // what was never fetched. That bound, not the estimator, is why the poll cadence has to
  // step up before the timer gets anywhere near an alarm threshold (RELAXED_ABOVE_SEC).
  function noteChainTimer(remainingSec) {
    if (!Number.isFinite(remainingSec) || remainingSec <= 0) return;
    const observed = Date.now() + remainingSec * 1000;
    if (state.chainDeadline == null || observed < state.chainDeadline) {
      state.chainDeadline = observed;
    }
  }

  function clearChainEstimate() {
    state.chainDeadline = null;
    state.chainRunHits = null;
  }

  function chainRemaining() {
    if (!state.chain?.active) return 0;
    // Torn's own bar is exact when we can read it (it's the number the player sees).
    const dom = readSidebarChainSeconds();
    if (dom != null) return dom;
    // Torn's absolute drop instant, converted to this member's clock. Nothing here decays
    // between polls — it is a fixed point that only moves when a hit pushes it out — so
    // this is the countdown on PDA, where there is no chain bar to read.
    if (state.chain.deadlineLocalMs != null) {
      return Math.max(0, Math.round((state.chain.deadlineLocalMs - Date.now()) / 1000));
    }
    if (state.chainDeadline != null) {
      return Math.max(0, Math.round((state.chainDeadline - Date.now()) / 1000));
    }
    return Math.max(0, state.chain.timeout - Math.floor((Date.now() - state.chain.fetchedAt) / 1000));
  }

  function duration(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
    return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }

  function countdownTo(iso) {
    if (!iso) return null;
    return Math.max(0, Math.floor((new Date(iso).getTime() - Date.now()) / 1000));
  }

  // --- Times that have to keep moving between polls ------------------------------------
  // A time value baked into the panel's HTML only changes when the panel is rebuilt, and
  // rebuilds happen on the data poll — so "last attack … 00:07 ago" sat frozen and then
  // jumped three seconds at a time, which reads as a broken clock rather than a clock
  // that is merely coarse. The drop timer and the shift banner already had per-second
  // updates, each hand-wired to its own element id; these two attributes generalise that,
  // so anything time-relative can opt in by stamping its anchor and tick() will keep it
  // honest without a rebuild:
  //
  //   data-tocw-since  unix seconds (TORN's clock) of a past event  → renders elapsed
  //   data-tocw-until  epoch ms (the local clock) of a future one   → renders remaining
  function elapsedSpan(tornUnixSec) {
    return `<span data-tocw-since="${Number(tornUnixSec) || 0}">${duration(secondsSinceTorn(tornUnixSec) ?? 0)}</span>`;
  }

  function countdownSpan(seconds) {
    const secs = Math.max(0, Math.floor(Number(seconds) || 0));
    return `<span data-tocw-until="${Date.now() + secs * 1000}">${duration(secs)}</span>`;
  }

  function tickRelativeTimes(box) {
    for (const el of box.querySelectorAll("[data-tocw-since]")) {
      const secs = secondsSinceTorn(el.getAttribute("data-tocw-since"));
      if (secs != null) el.textContent = duration(secs);
    }
    for (const el of box.querySelectorAll("[data-tocw-until]")) {
      const at = Number(el.getAttribute("data-tocw-until"));
      if (Number.isFinite(at)) el.textContent = duration((at - Date.now()) / 1000);
    }
  }

  function tctTime(iso, withDate = false) {
    if (!iso) return "--";
    const d = new Date(iso);
    const opts = withDate
      ? { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" }
      : { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" };
    return `${d.toLocaleString("en-US", opts)} TCT`;
  }

  function nextBonus(current) {
    const target = BONUS_MILESTONES.find((n) => n > current);
    if (!target) return null;
    return { target, toGo: target - current };
  }

  function localTime(iso) {
    if (!iso) return "--";
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return "--";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }

  // Bare "HH:MM" in TCT (UTC), no zone suffix — for building compact time ranges.
  function hhmmTct(iso) {
    if (!iso) return "--";
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return "--";
    return d.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
  }

  // Two clean, non-breaking lines: the TCT window and the viewer-local window, each
  // with a small zone tag — so nothing wraps mid-value in the narrow time column.
  function shiftLabel(shift) {
    const tct = `${hhmmTct(shift.shift_start)}–${hhmmTct(shift.shift_end)}`;
    const local = `${localTime(shift.shift_start)}–${localTime(shift.shift_end)}`;
    return `<span class="tocw-when-tct">${tct}<span class="tocw-when-zone"> TCT</span></span>` +
      `<span class="tocw-when-local">${local}<span class="tocw-when-zone"> local</span></span>`;
  }

  // --- Online status: what we know, and how sure we are of it --------------------------
  // The panel makes claims off this ("current watcher is not online", the handoff nag, the
  // coloured dot), and it was making them off whatever value happened to be at hand. Two
  // ways that went wrong, both reported as "it says they're offline when they're not":
  //
  //   - The backend payload's flag is NULL for an identity-only session whenever its 25s
  //     roster cache is cold, which is most of the time. `null !== "Online"` is true, so
  //     the panel announced the watcher was offline on no evidence whatsoever.
  //   - Unknown and Offline rendered identically (statusClass fell through to the red dot),
  //     so "we don't know" looked exactly like "they've gone".
  //
  // So statuses now travel WITH their age and the freshest source wins. Note the third
  // source: a hit we watched land is proof of presence that no roster snapshot can beat.

  // Seconds since a TORN unix timestamp, on a common clock. The member's own clock may be
  // off by a minute either way (see noteServerClock) — which matters here, because a phone
  // running fast makes a hit that just landed look minutes old.
  function secondsSinceTorn(unixSec) {
    const ts = num(unixSec);
    if (!ts || ts <= 0) return null;
    const offset = serverClockOffsetSec() ?? 0;
    return Math.max(0, Math.floor(Date.now() / 1000 - offset - ts));
  }

  // Unix seconds of this member's most recent counted chain hit, or null. Only present on
  // the direct-Torn attack parse; the backend leaderboard fallback carries no timestamps.
  function lastHitAt(playerId) {
    const ts = num(state.attacks?.hitAt?.[playerId]);
    return ts && ts > 0 ? ts : null;
  }

  // { status, ageMs, stale, source } — best available reading for one member.
  // `payloadStatus` is whatever the schedule payload had for them (may be null).
  function statusInfo(id, payloadStatus) {
    const nid = Number(id);
    const now = Date.now();
    const options = [];
    if (payloadStatus) {
      const at = state.scheduleConfirmedAt;
      options.push({ status: payloadStatus, ageMs: at == null ? Infinity : now - at, source: "payload" });
    }
    if (Number.isFinite(nid) && nid > 0) {
      const own = state.tornRoster?.[nid]?.status;
      if (own) options.push({ status: own, ageMs: state.rosterAt == null ? Infinity : now - state.rosterAt, source: "roster" });
      const hitAge = secondsSinceTorn(lastHitAt(nid));
      if (hitAge != null) options.push({ status: "Online", ageMs: hitAge * 1000, source: "hit" });
    }
    if (!options.length) return { status: null, ageMs: Infinity, stale: true, source: null };
    const best = options.reduce((a, b) => (b.ageMs < a.ageMs ? b : a));
    return { ...best, stale: best.ageMs > STATUS_STALE_MS };
  }

  // True only when we can actually stand behind "they are not at their keyboard".
  function statusIsOffline(info) {
    return Boolean(info && info.status && !info.stale && info.status !== "Online");
  }

  function statusClass(status) {
    if (status === "Online") return "ok";
    if (status === "Idle") return "warn";
    if (status === "Offline") return "bad";
    return ""; // unknown — the neutral grey dot, never the red one
  }

  // The dot only wears a colour we can defend; anything unconfirmed goes grey.
  function statusDotClass(info) {
    return info && !info.stale ? statusClass(info.status) : "";
  }

  // The word beside the dot. A reading we can no longer vouch for says so instead of
  // repeating a status that may be minutes old.
  function statusText(info) {
    return info && info.status && !info.stale ? info.status : "Unknown";
  }

  function statusTitle(info) {
    if (!info || info.status == null) return "Online status unknown — no recent reading";
    if (!info.stale) return info.source === "hit" ? `${info.status} — hit ${duration(info.ageMs / 1000)} ago` : info.status;
    return `Last known ${info.status}, ${duration(info.ageMs / 1000)} ago — not confirmed since`;
  }

  // --- The shift sheet, in ONE shape -----------------------------------------------
  // The backend serves shifts two different ways — session mode flattens the watcher onto
  // the row (watcher_id / backup_watcher_id), token mode nests them (main / backup) — and
  // five separate functions each re-derived that branch for themselves. Two of them got it
  // wrong: currentAndNextShift read only the session shape, so every link-mode viewer saw
  // "No watcher assigned" on a fully staffed sheet, and absentMembers dropped the player id
  // so names couldn't resolve. Both were the same mistake, made independently.
  //
  // So the branch lives here once and nowhere else. A new consumer reads allShifts() and
  // physically cannot forget a shape.
  function slotOf(id, name, online, locked) {
    const pid = num(id);
    return { id: pid, name: name ?? null, online: online ?? null, filled: pid != null && pid > 0, locked: Boolean(locked) };
  }

  function allShifts() {
    if (Array.isArray(state.watch?.shifts)) {
      return state.watch.shifts.map((s) => ({
        id: s.id,
        start: s.shift_start,
        end: s.shift_end,
        main: slotOf(s.watcher_id, s.watcher_name, s.watcher_online_status, s.locked),
        backup: slotOf(s.backup_watcher_id, s.backup_watcher_name, s.backup_watcher_online_status, s.backup_locked),
      }));
    }
    if (Array.isArray(state.signup?.shifts)) {
      return state.signup.shifts.map((s) => ({
        id: s.id,
        start: s.shift_start,
        end: s.shift_end,
        // The signup payload carries an explicit `filled`, which is what says a slot is
        // taken when the id is redacted — so it wins over inferring from the id.
        main: { ...slotOf(s.main?.watcher_id, s.main?.watcher_name, s.main?.online_status, s.main?.locked), filled: Boolean(s.main?.filled) },
        backup: { ...slotOf(s.backup?.watcher_id, s.backup?.watcher_name, s.backup?.online_status, s.backup?.locked), filled: Boolean(s.backup?.filled) },
      }));
    }
    return [];
  }

  // Does this window contain `at`? Five call sites open-coded this comparison.
  function coversAt(shift, at) {
    return new Date(shift.start).getTime() <= at && new Date(shift.end).getTime() > at;
  }

  // The "Current watcher" / "Next watcher" cards. Returns the payload-ish shape those
  // renderers already expect, built from the one normalized source.
  function currentAndNextShift() {
    const now = Date.now();
    const shifts = allShifts();
    const asCard = (s) => (s
      ? {
          shift_start: s.start,
          shift_end: s.end,
          watcher_id: s.main.id,
          watcher_name: s.main.name,
          watcher_online_status: s.main.online,
        }
      : null);
    return {
      current: asCard(shifts.find((s) => coversAt(s, now)) || null),
      next: asCard(shifts.find((s) => new Date(s.start).getTime() > now) || null),
    };
  }

  // --- Who "you" are, and which of the shifts are yours ------------------------

  // The viewer's Torn id: from the session (session mode) or the cached signup
  // identity (token mode). Null when we don't know who's watching (nothing personal).
  function viewerId() {
    const sid = state.watch?.viewer?.player_id ?? state.signup?.viewer?.player_id;
    if (sid != null) return Number(sid);
    const identity = getSignupIdentity();
    return identity && identity.id != null ? Number(identity.id) : null;
  }

  // Every shift the viewer holds (main or backup), across both payload shapes,
  // sorted by start. Empty when the viewer holds none / is unknown.
  function viewerShifts() {
    const vid = viewerId();
    if (vid == null) return [];
    const out = [];
    for (const s of allShifts()) {
      if (s.main.id === vid) out.push({ start: s.start, end: s.end, role: "main" });
      if (s.backup.id === vid) out.push({ start: s.start, end: s.end, role: "backup" });
    }
    return out.sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  }

  // The viewer's currently-active shift (if on watch now) and their next upcoming one.
  function viewerShiftStatus() {
    const now = Date.now();
    const mine = viewerShifts();
    const active = mine.find((s) => coversAt(s, now)) || null;
    const next = mine.find((s) => new Date(s.start).getTime() > now) || null;
    return { active, next };
  }

  // MAIN-slot view for coverage/handoff: {start, end, id, name, online}.
  function normalizedShifts() {
    return allShifts().map((s) => ({
      start: s.start, end: s.end, id: s.main.id, name: s.main.name, online: s.main.online,
    }));
  }

  // Handoff readiness for the shift that's ending: is the NEXT slot covered by someone
  // online? Returns null until the current shift is within HANDOFF_WARN of ending.
  //  - "gap":   no next watcher assigned at all
  //  - "risk":  next watcher assigned but not Online (idle/offline)
  //  - "ready": next watcher assigned and Online
  function handoffStatus() {
    const rows = normalizedShifts();
    const now = Date.now();
    const current = rows.find((s) => coversAt(s, now)) || null;
    if (!current) return null;
    const handoffAt = new Date(current.end).getTime();
    const endsIn = Math.floor((handoffAt - now) / 1000);
    if (endsIn > HANDOFF_WARN_SECS) return null;
    // The shift that covers the instant this one ends (the contiguous next slot). If
    // nothing covers it, there's an immediate unmanned gap right after the handoff.
    const cover = rows.find((s) => coversAt(s, handoffAt)) || null;
    // A missing assignment is a fact about the sheet, so it stands even on old data.
    if (!cover || cover.id == null) return { state: "gap", endsIn, name: null, online: null, stale: false };
    // Whether they're ONLINE is not. That comes from the throttled schedule poll, and
    // claiming "the next watcher isn't online" off a two-minute-old roster is how a panel
    // ends up waking someone to chase a watcher who has been at their desk the whole time.
    // Say we don't know instead — the handoff is still flagged, just without the false claim.
    // A NAME is stable, so resolving it from any roster we have is always fine; the status
    // goes through statusInfo, which picks the freshest source and reports its age.
    const name = rosterName(cover.id, cover.name || `ID ${cover.id}`);
    const info = statusInfo(cover.id, cover.online ?? null);
    if (info.status == null || info.stale) {
      return { state: "unknown", endsIn, id: cover.id, name, online: null, stale: true };
    }
    return { state: info.status === "Online" ? "ready" : "risk", endsIn, id: cover.id, name, online: info.status, stale: false };
  }

  // "~Xm" ETA to close a gap of `toGo` hits at `pacePerMin`. Empty when unknown.
  function etaText(toGo, pacePerMin) {
    if (!pacePerMin || pacePerMin <= 0 || toGo <= 0) return "";
    const mins = toGo / pacePerMin;
    if (!Number.isFinite(mins)) return "";
    if (mins < 1) return "~<1m";
    if (mins < 60) return `~${Math.round(mins)}m`;
    return `~${Math.floor(mins / 60)}h ${Math.round(mins % 60)}m`;
  }

  // --- Alarms (opt-in): sound (WebAudio), vibration, and a panel flash ---------

  let audioCtx = null;
  // Must be primed by a user gesture (the alarm toggle) or the browser/PDA blocks
  // audio; resuming a suspended context here is what makes later beeps actually play.
  function primeAudio() {
    try {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        audioCtx = new Ctx();
      }
      if (audioCtx.state === "suspended") void audioCtx.resume();
    } catch {
      audioCtx = null;
    }
  }

  // One WebAudio tone sequence. beep() and chime() were 24 near-identical lines each —
  // same context guard, same peak clamp, same oscillator+gain envelope loop — differing
  // only in the frequencies, the spacing and how fast each note decayed.
  function playTones(freqs, { type = "square", spacing = 0.18, decay = 0.15 } = {}) {
    if (!audioCtx) primeAudio();
    if (!audioCtx) return;
    const peak = Math.max(0.0002, state.alarmVolume); // exponential ramps can't hit 0
    try {
      const t0 = audioCtx.currentTime;
      freqs.forEach((f, i) => {
        const at = t0 + i * spacing;
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = type;
        osc.frequency.value = f;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(peak, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + decay);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(at);
        osc.stop(at + decay + 0.02);
      });
    } catch {
      /* audio can fail on some webviews — never let it break the tick */
    }
  }

  function beep(count = 1, freq = 880, type = "square") {
    playTones(new Array(count).fill(freq), { type });
  }

  // Named tone presets so watchers can pick a sound they'll actually notice.
  const ALARM_TONES = ["beep", "chime", "siren"];
  function playAlarmSound(kind) {
    const drop = kind === "drop";
    if (state.alarmTone === "chime") return beep(drop ? 3 : 2, drop ? 1320 : 988, "sine");
    if (state.alarmTone === "siren") return beep(drop ? 4 : 2, drop ? 860 : 640, "sawtooth");
    return beep(drop ? 3 : 2, drop ? 990 : 740, "square"); // beep (default)
  }

  function flashPanel(kind) {
    const box = document.getElementById("tocw");
    if (!box) return;
    const cls = kind === "drop" ? "tocw-flash-bad" : "tocw-flash-warn";
    box.classList.remove(cls);
    void box.offsetWidth; // restart the animation
    box.classList.add(cls);
    setTimeout(() => box.classList.remove(cls), 1500);
  }

  function notify(message) {
    try {
      if (typeof GM_notification === "function") {
        GM_notification({ title: "Chain Watch", text: message, timeout: 8000, silent: !state.alarmSound });
      }
    } catch {
      /* notifications unavailable */
    }
  }

  // Speak an alert aloud (voice countdown). cancel() first so alerts don't queue up
  // into a backlog when several fire close together near the drop.
  function speak(message) {
    try {
      const synth = window.speechSynthesis;
      if (!synth || typeof SpeechSynthesisUtterance !== "function") return;
      const u = new SpeechSynthesisUtterance(String(message));
      u.rate = 1.1;
      u.volume = Math.max(0.15, state.alarmVolume);
      synth.cancel();
      synth.speak(u);
    } catch {
      /* TTS unavailable on this webview */
    }
  }

  // A short rising chime (distinct from the alarm) for bonus celebrations.
  function chime(freqs) {
    playTones(freqs || [660, 880, 1174], { type: "sine", spacing: 0.13, decay: 0.22 });
  }

  // Bonus milestone landed: a green flash + rising chime + a celebratory notice.
  function celebrate(milestone) {
    const box = document.getElementById("tocw");
    if (box) {
      box.classList.remove("tocw-flash-good");
      void box.offsetWidth;
      box.classList.add("tocw-flash-good");
      setTimeout(() => box.classList.remove("tocw-flash-good"), 1500);
    }
    chime();
    state.notice = `🎉 ${Number(milestone).toLocaleString()} chain bonus!`;
  }

  function fireAlarm(kind, message) {
    if (state.alarmSound) playAlarmSound(kind);
    if (state.alarmVibrate) {
      try {
        navigator.vibrate?.(kind === "drop" ? [130, 60, 130, 60, 220] : [200, 100, 200]);
      } catch {
        /* not supported */
      }
    }
    if (state.alarmFlash) flashPanel(kind);
    if (state.alarmNotify) notify(message);
    if (state.alarmVoice) speak(message);
    state.notice = message;
  }

  // --- Screen wake lock: keep a phone/PDA awake while on watch so the alarm fires ---
  let wakeLock = null;
  async function acquireWakeLock() {
    try {
      if (wakeLock || !("wakeLock" in navigator)) return;
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener?.("release", () => { wakeLock = null; });
    } catch {
      wakeLock = null; // denied / unsupported — silently do without
    }
  }
  function releaseWakeLock() {
    try {
      wakeLock?.release?.();
    } catch {
      /* ignore */
    }
    wakeLock = null;
  }
  // Hold the lock while you're the active watcher, or a chain is live and alarms are
  // armed (you're actively hitting). The OS drops the lock when the tab hides, so this
  // (called each tick + on visibility change) re-acquires it when you come back.
  function updateWakeLock() {
    const want = state.wakeLockEnabled
      && document.visibilityState === "visible"
      && (Boolean(viewerShiftStatus().active) || (Boolean(state.chain?.active) && state.alarm));
    if (want && !wakeLock) void acquireWakeLock();
    else if (!want && wakeLock) releaseWakeLock();
  }

  // Per-poll chain lifecycle: accumulate YOUR hits across the chain (dedup by
  // timestamp), celebrate bonus milestones, snapshot a post-chain summary when it
  // ends, and auto-enter/exit focus mode on your shift. Runs after each data poll.
  function updateChainLifecycle() {
    const active = Boolean(state.chain?.active);
    const cur = state.chain?.current || 0;

    // A DIFFERENT chain run, identified by Torn's own chain id. This catches the case the
    // active/!wasChainActive edge cannot: one chain ending and the next starting between
    // two polls (easy on the relaxed cadence, or across a backgrounded tab), where we
    // never observe active=false and would otherwise carry the previous chain's peak,
    // your-hits and bonus tracking straight into the new one — and merge them into its
    // "chain ended" recap. id is 0 when Torn omits it, in which case nothing changes.
    const id = state.chain?.id || 0;
    const newRun = active && id > 0 && state.lastChainId != null && id !== state.lastChainId;
    if (active) state.lastChainId = id;

    // No recap is carried across a newRun on purpose: reaching this branch means we never
    // saw the previous chain end, so its totals are partial by definition and a "chain
    // ended: 40 hits" card built from them would understate a chain we simply missed.
    if (newRun) clearChainEstimate();
    if ((active && !state.wasChainActive) || newRun) {
      // A fresh chain started — reset the per-chain accumulators.
      state.chainYourHits = 0;
      state.chainYourRespect = 0;
      state.chainSeenTs = new Set();
      state.chainPeak = 0;
      state.lastBonusPassed = BONUS_MILESTONES.filter((n) => n <= cur).pop() || 0;
      state.chainSummary = null;
    }

    if (active) {
      state.chainPeak = Math.max(state.chainPeak, cur);
      // Accumulate your hits over the whole chain from the direct attack feed (deduped
      // by timestamp so overlapping poll windows don't double-count).
      const mine = state.attacks?.mine;
      if (Array.isArray(mine?.ts)) {
        for (let i = 0; i < mine.ts.length; i += 1) {
          const t = mine.ts[i];
          if (!state.chainSeenTs.has(t)) {
            state.chainSeenTs.add(t);
            state.chainYourHits += 1;
            state.chainYourRespect += mine.respect?.[i] || 0;
          }
        }
      }
      // Bonus celebration when a milestone is crossed.
      if (state.celebrate) {
        const passed = BONUS_MILESTONES.filter((n) => n <= cur).pop() || 0;
        if (passed > state.lastBonusPassed) {
          state.lastBonusPassed = passed;
          celebrate(passed);
        }
      }
    }

    if (!active && state.wasChainActive && state.chainPeak > 0) {
      // Chain just ended — snapshot the recap.
      state.chainSummary = {
        totalHits: state.chainPeak,
        yourHits: state.chainYourHits,
        yourRespect: state.chainYourRespect,
      };
    }

    if (state.autoFocus && !state.settingsOpen) {
      // React only to on-watch TRANSITIONS so a manual focus toggle mid-shift sticks.
      const onWatch = Boolean(viewerShiftStatus().active);
      if (onWatch && !state.wasOnWatch && !state.focus) {
        state.focus = true;
        gmSet(STORE.focus, true);
      } else if (!onWatch && state.wasOnWatch && state.focus) {
        state.focus = false;
        gmSet(STORE.focus, false);
      }
      state.wasOnWatch = onWatch;
    }

    state.wasChainActive = active;
    pruneFiredShift();
  }

  // firedShift keys are `<shift ISO start>:<kind>` and were never removed, so a long-lived
  // tab across many chains accumulated them without bound. Shifts that finished a day ago
  // can never fire again, so drop them. Cheap, and only walks the set once it's large.
  function pruneFiredShift() {
    if (state.firedShift.size < 64) return;
    const cutoff = Date.now() - 86400000;
    for (const key of state.firedShift) {
      const at = new Date(key.slice(0, key.lastIndexOf(":"))).getTime();
      if (Number.isFinite(at) && at < cutoff) state.firedShift.delete(key);
    }
  }

  // Runs every second (even while collapsed/hidden — the whole point is to alert you
  // when you're NOT looking). Fires each drop threshold once per chain run, re-arming
  // when a fresh hit pushes the timer back up; warns before + at your shift start.
  function evaluateAlarms() {
    if (!state.alarm) return;

    if (state.chain?.active && chainStaleness().stale && !sidebarTimerLive()) {
      // The countdown is running off a snapshot nothing has confirmed in a while, so a
      // "drops in 10s" alarm here would be a guess. Say the true thing once instead —
      // a wrong drop alarm is worse than none, because watchers stop trusting the alarm.
      // Exempt when torn.com's own chain bar is feeding us the countdown: the API being
      // stale doesn't make the timer wrong, and that's when the alarm matters most.
      if (!state.firedDrop.has("stale")) {
        state.firedDrop.add("stale");
        fireAlarm("drop", "Chain data went stale — check the chain on Torn.");
      }
    } else if (state.chain?.active) {
      const remaining = chainRemaining();
      // A fresh hit reset the timer upward → re-arm the thresholds for this run.
      if (state.lastRemaining != null && remaining > state.lastRemaining + 3) state.firedDrop.clear();
      state.lastRemaining = remaining;
      for (const t of effThresholds()) {
        if (remaining > 0 && remaining <= t && !state.firedDrop.has(t)) {
          state.firedDrop.add(t);
          fireAlarm("drop", chainWarmup()
            ? `Warm-up ends in ${remaining}s — ${CHAIN_WARMUP_HITS - state.chain.current} more to start the chain!`
            : `Chain drops in ${remaining}s — HIT NOW!`);
          break; // one alert per tick
        }
      }
    } else {
      state.firedDrop.clear();
      state.lastRemaining = null;
    }

    const { active, next } = viewerShiftStatus();
    if (next) {
      const secs = countdownTo(next.start);
      if (secs != null) {
        const warnKey = `${next.start}:warn`;
        const nowKey = `${next.start}:now`;
        if (secs <= SHIFT_WARN_SECS && secs > 30 && !state.firedShift.has(warnKey)) {
          state.firedShift.add(warnKey);
          fireAlarm("shift", `Your ${next.role} shift starts in ${Math.max(1, Math.round(secs / 60))}m — get ready.`);
        }
        if (secs <= 5 && !state.firedShift.has(nowKey)) {
          state.firedShift.add(nowKey);
          fireAlarm("shift", "Your shift is starting now.");
        }
      }
    }
    if (active) {
      const liveKey = `${active.start}:live`;
      if (!state.firedShift.has(liveKey)) {
        state.firedShift.add(liveKey);
        fireAlarm("shift", "You're on watch now — keep the chain alive.");
      }
      // Handoff: your shift is ending and the next slot isn't covered by someone online.
      const handoff = handoffStatus();
      if (handoff && (handoff.state === "gap" || handoff.state === "risk")) {
        const handoffKey = `${active.start}:handoff`;
        if (!state.firedShift.has(handoffKey)) {
          state.firedShift.add(handoffKey);
          fireAlarm("shift", handoff.state === "gap"
            ? "No watcher scheduled after you — get the next slot covered!"
            : `Next watcher (${handoff.name}) isn't online — ping them before you hand off.`);
        }
      }
    }
  }

  // Drop-timer urgency: green while comfortable, amber approaching, red (pulsing) close.
  // Plain-language account of where the countdown is coming from and whether it's exact.
  // Deliberately visible (the TORN LIVE tooltip) so this is verifiable in the field rather
  // than something we assume: if Torn stops sending a header, it says so instead of
  // silently degrading to a bounded guess.
  function timerSourceLabel() {
    // The chain.end observation is appended to EVERY branch, not just the one that uses
    // it. On desktop the sidebar always wins, so reporting only that meant the panel
    // could never tell anyone whether chain.end tracks — the one thing worth knowing.
    if (sidebarTimerLive()) {
      return `Exact — read from Torn's own chain bar on this page.${endTracksNote()}`;
    }
    const src = state.chain?.timeSource;
    const stale = state.chain?.staleSec;
    if (src === "chain.end") {
      const off = serverClockOffsetSec();
      const skew = off == null ? "" : ` Your clock differs from Torn's by ${off >= 0 ? "+" : ""}${off.toFixed(1)}s, corrected for.`;
      const age = Math.round(stale || 0);
      return `Exact — counting down to Torn's absolute drop time (chain.end).`
        + `${age > 1 ? ` That response was ${age}s old.` : " The endpoint answered live (no cache lag)."}${skew}`;
    }
    if (src === "age") {
      return `Exact — corrected with the response's Age header (was ${Math.round(stale || 0)}s cached).`;
    }
    if (src === "date") {
      return `Corrected to ~1s using the response Date header (was ~${Math.round(stale || 0)}s cached).`;
    }
    return `Anchored to the last reading and counting down locally — accurate to within the poll interval.${endTracksNote()}`;
  }

  // What we have observed about chain.end, in one sentence, appended everywhere.
  function endTracksNote() {
    if (endTracks === true) return " Torn's chain.end tracks the last hit, so it is the real drop deadline.";
    if (endTracks === false) return " Torn's chain.end does NOT move when a hit lands, so it is ignored.";
    return " Still watching whether Torn's chain.end moves when a hit lands.";
  }

  function timerUrgencyClass(remaining) {
    if (remaining <= 0) return "";
    if (remaining <= 30) return "u-bad";
    if (remaining <= 60) return "u-warn";
    return "u-ok";
  }

  function createShell() {
    if (!document.getElementById("tocw-style")) {
      const style = document.createElement("style");
      style.id = "tocw-style";
      style.textContent = `
      #tocw {
        position: fixed;
        left: 82px;
        bottom: 124px;
        width: 390px;
        min-width: ${MIN_PANEL_W}px;
        max-height: min(680px, calc(100vh - 148px));
        display: flex;
        flex-direction: column;
        overflow: hidden;
        z-index: 2147483646;
        background: #101923;
        color: #eaf3ff;
        border: 1px solid #38495e;
        border-radius: 10px;
        box-shadow: 0 14px 34px rgba(0,0,0,.42);
        font-family: Arial, sans-serif;
        font-size: 13px;
        pointer-events: auto;
      }
      #tocw * { box-sizing: border-box; }
      #tocw-resize {
        position: absolute;
        right: 1px;
        bottom: 1px;
        width: 18px;
        height: 18px;
        cursor: nwse-resize;
        touch-action: none;
        z-index: 3;
        border-bottom-right-radius: 9px;
        background: linear-gradient(135deg, transparent 46%, #46596f 46%, #46596f 56%, transparent 56%, transparent 68%, #46596f 68%, #46596f 78%, transparent 78%);
      }
      #tocw-resize:hover { background: linear-gradient(135deg, transparent 46%, #6f88a6 46%, #6f88a6 56%, transparent 56%, transparent 68%, #6f88a6 68%, #6f88a6 78%, transparent 78%); }
      #tocw button, #tocw-modal button {
        cursor: pointer;
        border: 1px solid #34465d;
        border-radius: 7px;
        background: #182335;
        color: #f7fbff;
        font-weight: 700;
        padding: 7px 9px;
      }
      #tocw button.primary, #tocw-modal button.primary { background: #ff3b45; border-color: #ff3b45; }
      #tocw button.small { padding: 4px 7px; font-size: 11px; }
      #tocw button:disabled { opacity: .55; cursor: wait; }
      .tocw-head { flex: 0 0 auto; padding: 14px 14px 10px; border-bottom: 1px solid #25384d; cursor: move; touch-action: none; user-select: none; }
      .tocw-head button { cursor: pointer; }
      .tocw-title { font-size: 19px; font-weight: 800; margin: 0 0 5px; }
      .tocw-muted { color: #9eb4ce; font-size: 12px; line-height: 1.35; }
      .tocw-pills { display: flex; flex-wrap: wrap; gap: 5px; margin-bottom: 8px; }
      .tocw-pill { display: inline-flex; align-items: center; min-height: 21px; padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 800; background: #1d344f; color: #d9ebff; }
      .tocw-pill.ok { background: #103d2b; color: #d6ffe8; }
      .tocw-pill.warn { background: #67420c; color: #ffe1a7; }
      .tocw-pill.bad { background: #651922; color: #ffc6cc; }
      #tocw-launcher .tocw-l-badge { display: none; position: absolute; top: -9px; right: -10px; min-width: 20px; height: 20px; padding: 0 5px; box-sizing: border-box; border-radius: 10px; border: 2px solid #1a222b; background: #ffb347; color: #201200; font: 800 11px/16px Arial, sans-serif; text-align: center; pointer-events: none; }
      #tocw-launcher .tocw-l-badge.on { display: block; }
      #tocw-launcher .tocw-l-badge.paid { background: #32d47b; color: #06210f; }
      #tocw-launcher.tocw-l-pulse { animation: tocw-l-ring 1.6s ease-out infinite; }
      #tocw-launcher.tocw-l-pulse-paid { animation: tocw-l-ring-paid 1.6s ease-out infinite; }
      @keyframes tocw-l-ring { 0% { box-shadow: 0 8px 22px rgba(0,0,0,.45), 0 0 0 0 rgba(255,179,71,.75); } 70%, 100% { box-shadow: 0 8px 22px rgba(0,0,0,.45), 0 0 0 14px rgba(255,179,71,0); } }
      @keyframes tocw-l-ring-paid { 0% { box-shadow: 0 8px 22px rgba(0,0,0,.45), 0 0 0 0 rgba(50,212,123,.7); } 70%, 100% { box-shadow: 0 8px 22px rgba(0,0,0,.45), 0 0 0 14px rgba(50,212,123,0); } }
      @media (prefers-reduced-motion: reduce) { #tocw-launcher.tocw-l-pulse, #tocw-launcher.tocw-l-pulse-paid { animation: none; } }
      .tocw-tab-count { display: inline-block; margin-left: 4px; padding: 0 6px; border-radius: 8px; background: #67420c; color: #ffe1a7; font-size: 10px; }
      .tocw-bank-row { border: 1px solid #2b3d52; border-radius: 7px; padding: 8px 9px; display: flex; flex-direction: column; gap: 5px; }
      .tocw-bank-row.mine { border-color: #3f84c4; }
      .tocw-bank-note { font-size: 12px; color: #d6e2ee; overflow-wrap: anywhere; }
      #tocw-bank-note { width: 100%; box-sizing: border-box; resize: vertical; min-height: 34px; font: inherit; font-size: 12px; }
      .tocw-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #5f6b7d; margin-right: 6px; }
      .tocw-dot.on { background: #3fa66b; }
      #tocw a.tocw-give { display: inline-flex; align-items: center; padding: 6px 10px; border-radius: 6px; background: #c8353a; border: 1px solid #e5484d; color: #fff; font-weight: 800; text-decoration: none; }
      .tocw-tabs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; background: #0a101c; border: 1px solid #2b3d52; border-radius: 7px; padding: 3px; }
      #tocw .tocw-tabs button { border: 0; background: transparent; color: #9fb2cf; font-weight: 700; }
      #tocw .tocw-tabs button.on { background: #1b2740; color: #fff; }
      /* v0.32.0 War tab — the site's War Room look (cards, red segmented buttons, stacked rows). */
      .tocw-tab-count.war { background: #e23b3b; color: #fff; }
      #tocw .tocw-war-pill { display: flex; width: 100%; justify-content: space-between; text-align: left; background: #3b1517; border: 1px solid #e5484d; color: #ffd7da; font-weight: 800; }
      .tocw-wr { display: flex; flex-direction: column; gap: 10px; }
      .tocw-wr-card { background: #161d28; border: 1px solid #232c3a; border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 9px; }
      .tocw-wr-card h3 { margin: 0; font-size: 14px; font-weight: 700; color: #e6ebf2; }
      .tocw-wr-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
      .tocw-wr-muted { color: #9aa7b8; font-weight: 400; }
      .tocw-wr-fine { font-size: 12px; color: #9aa7b8; line-height: 1.35; }
      .tocw-wr-fine.ok { color: #3ecf8e; } .tocw-wr-fine.warn { color: #e0a23b; } .tocw-wr-fine.note { color: #c7b8ff; }
      .tocw-wr-label { font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: #9aa7b8; margin-bottom: 5px; }
      .tocw-wr-big { font-size: 28px; font-weight: 800; letter-spacing: .02em; }
      .tocw-wr-score { display: flex; align-items: baseline; gap: 8px; }
      .tocw-wr-score .us { font-size: 24px; font-weight: 800; color: #3ecf8e; } .tocw-wr-score .them { font-size: 24px; font-weight: 800; color: #f25151; }
      .tocw-wr-bar { height: 6px; border-radius: 3px; background: #3b1517; overflow: hidden; } .tocw-wr-bar.thin { height: 4px; background: #0b0e13; }
      .tocw-wr-bar > div { height: 100%; background: #3ecf8e; } .tocw-wr-strip.stop .tocw-wr-bar > div { background: #e23b3b; } .tocw-wr-strip.warn .tocw-wr-bar > div { background: #e0a23b; }
      .tocw-wr-chips { display: flex; flex-wrap: wrap; gap: 5px; }
      .tocw-wr-star { background: none; border: 0; padding: 0 4px; margin-left: 4px; font-size: 16px; line-height: 1; cursor: pointer; color: #6b7a8c; vertical-align: middle; }
      .tocw-wr-star.on { color: #f2c94c; }
      .tocw-tgt-row { display: flex; align-items: center; gap: 8px; padding: 4px 0; border-bottom: 1px solid #22303f; }
      .tocw-tgt-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tocw-tgt-next { font-size: 10px; font-weight: 700; color: #f2c94c; text-transform: uppercase; }
      .tocw-tgt-add { display: flex; gap: 6px; margin: 8px 0 4px; }
      .tocw-tgt-add input { flex: 1; min-width: 0; }
      .tocw-wr-badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; white-space: nowrap; background: #1d2633; color: #9aa7b8; }
      .tocw-wr-badge.ready { background: rgba(62,207,142,.14); color: #3ecf8e; } .tocw-wr-badge.hosp { background: rgba(226,59,59,.16); color: #f25151; }
      .tocw-wr-badge.away { background: rgba(62,166,224,.14); color: #6cb6e6; } .tocw-wr-badge.jail { background: rgba(224,162,59,.16); color: #e0a23b; }
      .tocw-wr-strip { display: flex; flex-direction: column; gap: 6px; padding: 9px 11px; border: 1px solid #2f3b4d; border-radius: 8px; background: #11161f; }
      .tocw-wr-strip.warn { border-color: #6b4b16; background: #2a1f0d; color: #f0c27a; } .tocw-wr-strip.stop { border: 2px solid #e23b3b; background: #3b1517; color: #ffd7da; }
      .tocw-wr-alert { padding: 8px 10px; border-radius: 6px; font-size: 12px; background: #1d2638; border: 1px solid #34465d; color: #d9ebff; }
      .tocw-wr-alert.warn { background: #2a1f0d; border-color: #6b4b16; color: #f0c27a; } .tocw-wr-alert.stop { background: #3b1517; border-color: #e23b3b; color: #ffd7da; }
      .tocw-wr-alert.muted { color: #9aa7b8; }
      .tocw-wr-seg { display: grid; gap: 4px; padding: 4px; border: 1px solid #2f3b4d; border-radius: 8px; background: #0b0e13; }
      .tocw-wr-seg.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      #tocw .tocw-wr-seg button { min-height: 34px; border: 0; border-radius: 6px; background: transparent; color: #9aa7b8; font-weight: 700; padding: 6px 8px; }
      #tocw .tocw-wr-seg button.on { background: #e23b3b; color: #fff; }
      .tocw-wr-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-height: 34px; padding: 4px 12px; border: 1px solid #2f3b4d; border-radius: 6px; background: #1d2633; color: #e6ebf2 !important; font: 600 12px Arial, sans-serif; text-decoration: none !important; cursor: pointer; box-sizing: border-box; }
      .tocw-wr-btn.small { min-height: 26px; padding: 2px 8px; font-size: 11px; }
      .tocw-wr-btn.primary, .tocw-wr-btn.red { background: #e23b3b; border-color: transparent; color: #fff !important; }
      .tocw-wr-btn.retal { border-color: #e23b3b; color: #f25151 !important; } .tocw-wr-btn.assist { border-color: #e0a23b; color: #e0a23b !important; }
      .tocw-wr-btn[disabled] { opacity: .55; cursor: not-allowed; }
      #tocw button.tocw-wr-btn { padding: 4px 12px; } #tocw button.tocw-wr-btn.small { padding: 2px 8px; }
      #tocw button.tocw-wr-btn.primary { background: #e23b3b; border-color: transparent; }
      .tocw-wr-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      .tocw-wr-list { border: 1px solid #232c3a; border-radius: 8px; overflow: hidden; }
      .tocw-wr-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 7px 10px; align-items: start; padding: 10px; border-bottom: 1px solid #232c3a; }
      .tocw-wr-row:last-child { border-bottom: 0; }
      .tocw-wr-row.mine { background: rgba(62,207,142,.06); box-shadow: inset 3px 0 0 #3ecf8e; } .tocw-wr-row.avoid { opacity: .72; }
      .tocw-wr-full { grid-column: 1 / -1; min-width: 0; }
      .tocw-wr-name { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: 13px; font-weight: 700; } .tocw-wr-name.big { font-size: 15px; }
      .tocw-wr-dot { display: inline-block; flex: none; width: 9px; height: 9px; border-radius: 50%; background: #66738a; }
      .tocw-wr-dot.online { background: #3ecf8e; } .tocw-wr-dot.idle { background: #e6c84a; } .tocw-wr-dot.hospital { background: #e23b3b; } .tocw-wr-dot.travel { background: #6cb6e6; } .tocw-wr-dot.jail { background: #a98bf0; }
      .tocw-wr-state { font-size: 12px; margin-top: 2px; color: #9aa7b8; }
      .tocw-wr-state.online { color: #3ecf8e; } .tocw-wr-state.idle { color: #e6c84a; } .tocw-wr-state.hospital { color: #f25151; } .tocw-wr-state.travel { color: #6cb6e6; } .tocw-wr-state.jail { color: #a98bf0; }
      .tocw-wr-help { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 12px; } .tocw-wr-help > div:first-child { flex-basis: 100%; }
      .tocw-wr-help.retal > div:first-child { color: #f25151; } .tocw-wr-help.assist > div:first-child { color: #e0a23b; } .tocw-wr-help + .tocw-wr-help { margin-top: 6px; }
      .tocw-wr-mono { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
      .tocw-wr-tone.easy { color: #3ecf8e; font-weight: 700; } .tocw-wr-tone.fair { color: #e0a23b; font-weight: 700; } .tocw-wr-tone.tough { color: #f25151; font-weight: 700; }
      .tocw-wr-claim { min-width: 0; display: flex; flex-direction: column; align-items: flex-start; gap: 4px; }
      .tocw-wr-attack { justify-self: end; text-align: right; display: flex; flex-direction: column; align-items: flex-end; gap: 4px; max-width: 180px; }
      #tocw-launcher .tocw-l-badge.war { background: #e23b3b; color: #fff; }
      /* The claim strip on Torn's attack page (outside the panel). */
      #tocw-ab-host { position: relative; z-index: 100; margin: 6px 0; font: 13px Arial, sans-serif; }
      #tocw-ab-host .tocw-ab { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 8px; }
      #tocw-ab-host .tocw-ab-dot { width: 10px; height: 10px; border-radius: 50%; flex: none; }
      #tocw-ab-host .tocw-ab.mine { background: #0f2a1e; border: 1px solid #2c7a52; color: #d6ffe8; } #tocw-ab-host .tocw-ab.mine .tocw-ab-dot { background: #3fa66b; }
      #tocw-ab-host .tocw-ab.held { background: #3b1517; border: 2px solid #e5484d; color: #ffd7da; font-size: 14px; } #tocw-ab-host .tocw-ab.held .tocw-ab-dot { background: #e5484d; }
      #tocw-ab-host .tocw-ab.free { background: #13202f; border: 1px solid #3f84c4; color: #d9ebff; } #tocw-ab-host .tocw-ab.free .tocw-ab-dot { background: #5f6b7d; }
      #tocw-ab-host .tocw-ab.stop { background: #3b1517; border: 2px solid #e5484d; color: #ffd7da; font-size: 14px; }
      #tocw-ab-host .tocw-wr-fine { color: #9aa7b8; font-size: 12px; }
      /* v0.35.0 — the Overseer bar in Torn's sidebar */
      #tocw-dock { font: 12px Arial, Helvetica, sans-serif; color: #ddd; }
      #tocw-dock .tocw-d-bar { display: flex; height: 24px; border-radius: 5px; overflow: hidden; background: repeating-linear-gradient(135deg, #c42e34 0px, #c42e34 3px, #b5272d 3px, #b5272d 6px); box-shadow: inset 0 1px 0 rgba(255,255,255,.18); }
      #tocw-dock .tocw-d-toggle { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; padding: 0 6px 0 7px; border: 0; background: transparent; color: #fff; font: 700 13px Arial, Helvetica, sans-serif; cursor: pointer; text-align: left; text-shadow: 0 1px 0 rgba(0,0,0,.45); }
      #tocw-dock .tocw-d-logo { width: 14px; height: 18px; flex-shrink: 0; display: block; filter: drop-shadow(0 0 1px rgba(255,255,255,.55)); }
      #tocw-dock .tocw-d-name { white-space: nowrap; }
      #tocw-dock .tocw-d-chip { margin-left: auto; font-size: 11px; font-weight: 700; padding: 1px 5px; border-radius: 3px; background: rgba(0,0,0,.4); color: #fff; font-variant-numeric: tabular-nums; white-space: nowrap; text-shadow: none; }
      #tocw-dock .tocw-d-chip.warn { background: #8a5a00; color: #fff; }
      #tocw-dock .tocw-d-chip.bad { background: #fff; color: #b3262c; }
      #tocw-dock .tocw-d-chip.ok { background: #1f6b3d; color: #fff; }
      #tocw-dock .tocw-d-arrow { font-size: 10px; width: 10px; text-align: center; }
      #tocw-dock .tocw-d-pop { width: 26px; border: 0; border-left: 1px solid rgba(0,0,0,.3); background: rgba(0,0,0,.18); color: #fff; cursor: pointer; display: flex; align-items: center; justify-content: center; padding: 0; }
      #tocw-dock .tocw-d-body { margin-top: 3px; background: #2b2b2b; border: 1px solid #3b3b3b; border-radius: 5px; padding: 7px; display: flex; flex-direction: column; gap: 6px; }
      #tocw-dock .tocw-d-tabs { display: grid; gap: 2px; background: #1c1c1c; border-radius: 4px; padding: 2px; }
      #tocw-dock .tocw-d-tabs button { height: 22px; border: 0; border-radius: 3px; background: transparent; color: #aaa; font: 700 11px Arial, sans-serif; cursor: pointer; }
      #tocw-dock .tocw-d-tabs button.on { background: #b5272d; color: #fff; }
      #tocw-dock .tocw-d-row { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; color: #ccc; }
      #tocw-dock .tocw-d-row strong { color: #fff; }
      #tocw-dock .tocw-d-muted { color: #999; }
      #tocw-dock .tocw-d-timer { font-size: 20px; font-weight: 700; color: #9be05a; font-variant-numeric: tabular-nums; }
      #tocw-dock .tocw-d-timer.u-warn { color: #ffcf6b; }
      #tocw-dock .tocw-d-timer.u-bad { color: #ff6d76; }
      #tocw-dock .tocw-d-bar-track { height: 7px; border-radius: 4px; background: #1c1c1c; border: 1px solid #444; overflow: hidden; }
      #tocw-dock .tocw-d-bar-track div { height: 100%; background: #4f8de0; }
      #tocw-dock .tocw-d-bonus { color: #f2c46d; }
      #tocw-dock .tocw-d-alert { color: #ffdca1; }
      #tocw-dock .tocw-d-watch { border-top: 1px solid #3b3b3b; padding-top: 6px; display: flex; flex-direction: column; gap: 3px; color: #ccc; }
      #tocw-dock .tocw-d-watch a { color: #7fb3ff; }
      #tocw-dock .tocw-d-dot { display: inline-block; width: 7px; height: 7px; border-radius: 50%; background: #777; }
      #tocw-dock .tocw-d-dot.on { background: #3fa66b; }
      #tocw-dock .tocw-d-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; }
      #tocw-dock .tocw-d-hit, #tocw-dock .tocw-d-btn { display: flex; align-items: center; justify-content: center; height: 26px; border-radius: 4px; font: 700 12px Arial, sans-serif; cursor: pointer; text-decoration: none; box-sizing: border-box; }
      #tocw-dock .tocw-d-hit { border: 1px solid #e5484d; background: #8f1f24; color: #fff; }
      #tocw-dock .tocw-d-hit.urgent { background: #ff3b45; }
      #tocw-dock .tocw-d-btn { border: 1px solid #555; background: #3a3a3a; color: #eee; }
      #tocw-dock .tocw-d-btn.on { border-color: #e23b3b; background: #8f1f24; color: #fff; }
      #tocw-dock .tocw-d-btn.wide { width: 100%; }
      #tocw-dock .tocw-d-sec { font-size: 11px; font-weight: 700; color: #9a9a9a; text-transform: uppercase; letter-spacing: .04em; }
      #tocw-dock .tocw-d-sep { border-top: 1px solid #3b3b3b; }
      #tocw-dock .tocw-d-small { font-size: 11px; color: #bbb; }
      #tocw-dock .tocw-d-small.bad, #tocw-dock .tocw-d-alert.bad { color: #ffc6cc; }
      #tocw-dock .tocw-d-small.warn { color: #ffdca1; }
      #tocw-dock .tocw-d-input { box-sizing: border-box; width: 100%; border-radius: 4px; border: 1px solid #555; background: #1c1c1c; color: #fff; padding: 5px 6px; font: 12px Arial, sans-serif; resize: none; }
      #tocw-dock .tocw-d-quick { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }
      #tocw-dock .tocw-d-check { display: flex; align-items: center; gap: 6px; color: #ccc; }
      #tocw-dock .tocw-d-check input { margin: 0; }
      #tocw-dock .tocw-d-primary { display: flex; align-items: center; justify-content: center; height: 27px; border-radius: 4px; border: 1px solid #f25151; background: #e23b3b; color: #fff; font: 700 12px Arial, sans-serif; cursor: pointer; text-decoration: none; box-sizing: border-box; width: 100%; }
      #tocw-dock .tocw-d-primary[disabled], #tocw-dock .tocw-d-btn[disabled] { opacity: .6; cursor: default; }
      #tocw-dock .tocw-d-bankers { display: flex; align-items: center; gap: 5px; color: #ccc; }
      #tocw-dock .tocw-d-req { border-radius: 5px; padding: 7px; display: flex; flex-direction: column; gap: 5px; color: #ccc; }
      #tocw-dock .tocw-d-req.wait { border: 1px solid #8a5a00; background: #2f2614; }
      #tocw-dock .tocw-d-req.ok { border: 1px solid #2f6b47; background: #142a1d; }
      #tocw-dock .tocw-d-amt { color: #fff; font-size: 14px; }
      #tocw-dock .tocw-d-tag { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; color: #fff; }
      #tocw-dock .tocw-d-tag.wait { background: #8a5a00; }
      #tocw-dock .tocw-d-tag.ok { background: #1f6b3d; }
      #tocw-dock .tocw-d-note { color: #d6e2ee; overflow-wrap: anywhere; }
      #tocw-dock .tocw-d-qrow { border: 1px solid #3b3b3b; border-radius: 5px; background: #232323; padding: 6px 7px; display: flex; flex-direction: column; gap: 4px; }
      #tocw-dock .tocw-d-qrow.mine { border-color: #2f6b47; background: #17241b; }
      #tocw-dock .tocw-d-who { display: flex; align-items: center; gap: 5px; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
      #tocw-dock .tocw-d-who a { color: #7fb3ff; }
      #tocw-dock .tocw-d-give { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px; }
      #tocw-dock .tocw-d-give .tocw-d-btn { padding: 0 6px; }
      #tocw-dock .tocw-d-paid { color: #8fd14f; }
      #tocw-dock .tocw-d-link { border: 0; background: none; color: #7fb3ff; padding: 0; cursor: pointer; font: inherit; text-decoration: underline; }
      #tocw-compose-banner { margin: 8px 0; padding: 9px 12px; border-radius: 6px; background: #0f1724; border: 1px solid #2b3d52; color: #c9d3e3; font: 13px/1.4 system-ui, sans-serif; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      #tocw-compose-banner.ok { border-color: #2f6b47; }
      #tocw-compose-banner.bad { border-color: #651922; color: #ffc6cc; }
      #tocw-compose-banner.warn { border-color: #67420c; color: #ffdca1; }
      #tocw-compose-banner button { font: inherit; padding: 4px 10px; border-radius: 5px; border: 1px solid #3a4a66; background: #172238; color: #e6edf8; cursor: pointer; }
      #tocw-compose-banner button.primary { background: #c8353a; border-color: #e5484d; color: #fff; }
      .tocw-body { flex: 1 1 auto; min-height: 0; overflow: auto; padding: 12px 14px 14px; display: grid; gap: 10px; align-content: start; }
      .tocw-card { background: #0d141d; border: 1px solid #2b3d52; border-radius: 8px; padding: 10px; }
      .tocw-card-title { font-weight: 800; margin-bottom: 6px; }
      .tocw-big { font-size: 32px; font-weight: 900; letter-spacing: 0; line-height: 1; }
      .tocw-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .tocw-row { display: grid; grid-template-columns: 108px 1fr; gap: 12px; align-items: start; padding: 10px 4px 10px 10px; border-top: 1px solid #25384d; border-radius: 6px; }
      .tocw-row:first-child { border-top: 0; }
      /* Shift time: two non-breaking lines (TCT window, then local), tiny zone tags */
      .tocw-when-tct { display: block; white-space: nowrap; font-weight: 700; color: #eaf3ff; font-size: 12.5px; }
      .tocw-when-local { display: block; white-space: nowrap; font-size: 11px; color: #93a8c2; margin-top: 2px; }
      .tocw-when-zone { font-weight: 400; font-size: 10px; color: #7385a0; }
      /* Main + backup stack vertically, each its own clear line (role · who · action) */
      .tocw-slots { display: flex; flex-direction: column; gap: 7px; min-width: 0; }
      /* A slot is role · who · actions on one line. The actions were flex-shrink:0 while
         the name had min-width:0, so at phone widths the three buttons took everything and
         the name collapsed to a few pixels and spilled underneath them — the overlap in the
         PDA screenshot. Giving the name a real minimum makes the ACTIONS wrap to their own
         line instead, which is the right thing to give up first. */
      .tocw-slot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; row-gap: 6px; }
      .tocw-slot__role { min-width: 52px; font-weight: 700; color: #9eb4ce; }
      .tocw-slot--backup .tocw-slot__role { color: #7f93ad; }
      .tocw-slot__who { flex: 1 1 120px; min-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tocw-slot__actions { display: flex; gap: 5px; flex-wrap: wrap; justify-content: flex-end; flex-shrink: 0; margin-left: auto; }
      /* Member names link to their Torn profile. Explicit colors so torn.com's own anchor
         styles can't bleed in and turn them unreadable inside the panel. */
      .tocw-who { color: #eaf3ff; text-decoration: none; border-bottom: 1px dotted #5b708a; }
      .tocw-who:hover { color: #fff; border-bottom-color: #9eb4ce; }
      .tocw-dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; margin-right: 5px; background: #789; }
      .tocw-dot.ok { background: #32d47b; }
      .tocw-dot.warn { background: #f2b13c; }
      .tocw-dot.bad { background: #ff5d67; }
      /* Roster picker for assigning a slot. Scrolls inside its own box so a 100-member
         faction can't push the buttons below it off the panel. */
      .tocw-picker { max-height: 210px; overflow-y: auto; -webkit-overflow-scrolling: touch; border: 1px solid #2b3d52; border-radius: 7px; padding: 4px; }
      .tocw-pick { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; background: transparent; border: 0; border-radius: 6px; padding: 8px; font-weight: 600; }
      .tocw-pick:hover { background: #17263a; }
      .tocw-pick__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tocw-alert { padding: 8px 9px; border-radius: 7px; background: #21180b; border: 1px solid #67420c; color: #ffdca1; }
      .tocw-alert.bad { background: #231016; border-color: #651922; color: #ffc6cc; }
      .tocw-actions { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 8px; }
      .tocw-progress { height: 8px; background: #0a1018; border-radius: 999px; overflow: hidden; border: 1px solid #28394d; margin-top: 6px; }
      .tocw-progress span { display: block; height: 100%; background: #35b76f; }
      /* Drop-timer urgency */
      .tocw-big.u-ok, .tocw-focus-timer.u-ok, .tocw-cstatus-timer.u-ok { color: #6ff0a8; }
      .tocw-big.u-warn, .tocw-focus-timer.u-warn, .tocw-cstatus-timer.u-warn { color: #ffcf6b; }
      .tocw-big.u-bad, .tocw-focus-timer.u-bad, .tocw-cstatus-timer.u-bad { color: #ff6d76; animation: tocw-pulse .9s ease-in-out infinite; }
      @keyframes tocw-pulse { 0%,100% { opacity: 1; } 50% { opacity: .4; } }
      /* Focus (on-watch) mode + HIT button */
      .tocw-focus { text-align: center; padding: 6px 0 2px; }
      .tocw-focus-timer { font-size: 58px; font-weight: 900; line-height: 1; letter-spacing: -1px; }
      .tocw-focus-sub { font-size: 15px; margin-top: 4px; }
      .tocw-hit { display: block; width: 100%; text-align: center; text-decoration: none; padding: 12px; border-radius: 9px; font-weight: 900; font-size: 15px; background: #243447; color: #eaf3ff; border: 1px solid #3a5573; }
      .tocw-hit--setup { background: transparent; border-style: dashed; color: #cfe0f7; font-weight: 700; font-size: 13px; cursor: pointer; }
      .tocw-hit-sub { display: block; font-size: 11px; font-weight: 700; opacity: .85; margin-top: 2px; }
      .tocw-hit.urgent { background: #ff3b45; border-color: #ff6870; color: #fff; animation: tocw-pulse .8s ease-in-out infinite; }
      #tocw-focus.on { background: #234; border-color: #46617f; }
      /* Alarm flash on the whole panel */
      @keyframes tocw-flashbad { 30% { box-shadow: 0 0 0 4px rgba(255,60,72,.9), 0 0 34px rgba(255,60,72,.75); } 100% { box-shadow: 0 14px 34px rgba(0,0,0,.42); } }
      @keyframes tocw-flashwarn { 30% { box-shadow: 0 0 0 4px rgba(255,190,80,.85), 0 0 30px rgba(255,190,80,.6); } 100% { box-shadow: 0 14px 34px rgba(0,0,0,.42); } }
      @keyframes tocw-flashgood { 30% { box-shadow: 0 0 0 4px rgba(53,183,111,.9), 0 0 34px rgba(53,183,111,.7); } 100% { box-shadow: 0 14px 34px rgba(0,0,0,.42); } }
      #tocw.tocw-flash-bad { animation: tocw-flashbad 1.4s ease-out; }
      #tocw.tocw-flash-warn { animation: tocw-flashwarn 1.4s ease-out; }
      #tocw.tocw-flash-good { animation: tocw-flashgood 1.4s ease-out; }
      /* Active / your shift row highlight */
      .tocw-row.active { background: #12233a; box-shadow: inset 3px 0 0 #35b76f; }
      .tocw-row.mine { box-shadow: inset 3px 0 0 #ff9f43; }
      .tocw-row.active.mine { background: #1a2740; box-shadow: inset 3px 0 0 #ffce54; }
      .tocw-you { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 999px; font-size: 10px; font-weight: 800; background: #ff9f43; color: #201200; vertical-align: middle; }
      /* Watcher status banner + alarm button */
      .tocw-watch-banner { padding: 9px 10px; border-radius: 8px; font-weight: 800; display: flex; justify-content: space-between; gap: 8px; align-items: center; }
      .tocw-watch-banner.on { background: #103d2b; color: #d6ffe8; border: 1px solid #2f7d55; }
      .tocw-watch-banner.soon { background: #1d344f; color: #d9ebff; border: 1px solid #34506f; }
      .tocw-watch-banner .tocw-shift-time { font-size: 17px; font-weight: 900; }
      #tocw-alarm.on { background: #ff3b45; border-color: #ff6870; color: #fff; }
      /* Wide content (the leaderboard table) scrolls inside its own box, never the panel */
      .tocw-scroll-x { overflow-x: auto; -webkit-overflow-scrolling: touch; }
      /* Explicit colors so torn.com's own table styles can't bleed in (was black text) */
      .tocw-table { width: 100%; border-collapse: collapse; font-size: 12px; color: #eaf3ff; background: transparent; }
      .tocw-table th, .tocw-table td { text-align: right; padding: 5px 6px; border-top: 1px solid #25384d; white-space: nowrap; color: #eaf3ff; background: transparent; }
      .tocw-table th { color: #9eb4ce; font-weight: 700; }
      .tocw-table th:first-child, .tocw-table td:first-child { text-align: left; position: sticky; left: 0; background: #0d141d; }
      /* Compact drop-timer status shown only when minimized (hidden when expanded) */
      .tocw-cstatus { display: none; margin-top: 1px; white-space: nowrap; }
      .tocw-cstatus-timer { font-weight: 900; font-size: 21px; line-height: 1; }
      #tocw.collapsed { width: 240px; min-width: 0; height: auto; max-height: none; overflow: visible; }
      #tocw.collapsed .tocw-head { padding: 10px; border-bottom: 0; }
      #tocw.collapsed .tocw-pills { margin-bottom: 6px; }
      #tocw.collapsed .tocw-pills .tocw-pill:nth-child(n+2) { display: none; }
      #tocw.collapsed .tocw-title, #tocw.collapsed .tocw-subtitle { display: none; }
      #tocw.collapsed .tocw-cstatus { display: block; }
      #tocw.collapsed #tocw-focus { display: none; }
      #tocw.collapsed #tocw-collapse, #tocw.collapsed #tocw-hide, #tocw.collapsed #tocw-alarm { padding: 5px 8px; font-size: 12px; }
      #tocw.collapsed .tocw-body { display: none; }
      #tocw.collapsed #tocw-resize { display: none; }
      /* In-panel settings view (was a modal — now inherits the panel's z-index + drag) */
      .tocw-settings label { display: grid; gap: 5px; margin-bottom: 10px; color: #cfe0f7; font-size: 12px; font-weight: 700; }
      .tocw-settings input, .tocw-settings select, .tocw-settings textarea {
        width: 100%;
        padding: 9px 10px;
        border-radius: 7px;
        border: 1px solid #33465e;
        background: #0b1119;
        color: #f8fbff;
      }
      .tocw-settings textarea { font-family: inherit; font-size: 13px; resize: vertical; }
      .tocw-settings input[type="range"] { padding: 0; }
      .tocw-settings input[type="checkbox"] { width: auto; }
      .tocw-settings .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .tocw-settings .tocw-check { display: flex; align-items: center; gap: 8px; margin: 6px 0; font-weight: 700; color: #cfe0f7; font-size: 13px; }
      .tocw-settings .tocw-modal-actions { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; margin-top: 14px; }
      @media (max-width: 760px) {
        #tocw { left: 8px; right: 8px; top: auto; bottom: 8px; width: auto; max-height: 80vh; font-size: 14px; }
        #tocw .tocw-body { padding: 12px 12px 16px; gap: 12px; }
        #tocw button.small { padding: 8px 11px; font-size: 13px; }
        #tocw .tocw-actions button { padding: 11px 9px; }
        .tocw-settings .grid { grid-template-columns: 1fr; }
        .tocw-big { font-size: 30px; }
        .tocw-focus-timer { font-size: 64px; }
        /* Reclaim the fixed 108px time column: at phone widths it is a third of the row,
           and the shift window reads fine as a heading above the slots. */
        .tocw-row { grid-template-columns: 1fr; gap: 8px; padding: 12px 10px; }
        .tocw-when-tct, .tocw-when-local { display: inline; }
        .tocw-when-local { margin-left: 10px; }
        /* The coloured dot already encodes online status; the word beside it just competed
           with the name for space. Keep it on desktop, drop it here (the dot carries a
           title with the full status). */
        .tocw-slot__who .tocw-slot__status { display: none; }
        .tocw-slot__actions button.small { padding: 7px 9px; font-size: 12px; }
      }
    `;
      document.head.appendChild(style);
    }

    if (!document.getElementById("tocw")) {
      const box = document.createElement("div");
      box.id = "tocw";
      document.body.appendChild(box);
      applyPanelPosition(box);
    }
  }

  function bindDrag(box) {
    const handle = document.getElementById("tocw-drag-handle");
    if (!handle || handle.dataset.bound === "1") return;
    handle.dataset.bound = "1";
    handle.addEventListener("pointerdown", (event) => {
      if (event.button != null && event.button !== 0) return;
      if (event.target?.closest?.("button, input, textarea, select, a, summary")) return;
      const rect = box.getBoundingClientRect();
      const offsetX = event.clientX - rect.left;
      const offsetY = event.clientY - rect.top;
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.right = "auto";
      box.style.bottom = "auto";
      handle.setPointerCapture?.(event.pointerId);
      event.preventDefault();

      const move = (moveEvent) => {
        const next = clampPosition(
          moveEvent.clientX - offsetX,
          moveEvent.clientY - offsetY,
          box.offsetWidth,
          box.offsetHeight,
        );
        box.style.left = `${next.left}px`;
        box.style.top = `${next.top}px`;
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        savePanelPosition(box);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up, { once: true });
      window.addEventListener("pointercancel", up, { once: true });
    });
  }

  // Bottom-right grip: drag to resize the panel (touch-friendly for PDA). The
  // top-left is pinned so it grows toward the corner; the chosen size persists.
  function bindResize(box) {
    const grip = document.getElementById("tocw-resize");
    if (!grip || grip.dataset.bound === "1") return;
    grip.dataset.bound = "1";
    grip.addEventListener("pointerdown", (event) => {
      if (event.button != null && event.button !== 0) return;
      const rect = box.getBoundingClientRect();
      const startX = event.clientX;
      const startY = event.clientY;
      const startW = rect.width;
      const startH = rect.height;
      // Anchor the top-left corner so only width/height change under the grip.
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.right = "auto";
      box.style.bottom = "auto";
      box.style.maxHeight = "none";
      grip.setPointerCapture?.(event.pointerId);
      event.preventDefault();
      event.stopPropagation();

      const move = (moveEvent) => {
        const next = clampSize(startW + (moveEvent.clientX - startX), startH + (moveEvent.clientY - startY));
        box.style.width = `${next.width}px`;
        box.style.height = `${next.height}px`;
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        savePanelSize(box);
        savePanelPosition(box);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up, { once: true });
      window.addEventListener("pointercancel", up, { once: true });
    });
  }

  let lastRenderView = null;
  // The notice currently on screen and when it first appeared (see NOTICE_TTL_MS).
  let shownNotice = null;
  let shownNoticeAt = 0;
  // opts.background marks a render driven by the data loop (or a spinner) rather than by
  // a direct interaction with what's on screen.
  function render(opts = {}) {
    createShell();
    const box = document.getElementById("tocw");
    if (!box) return;
    // v0.35.0: docked in Torn's sidebar, the bar IS the panel — the floating panel and
    // the TO launcher stay out of the way (and wait while the sidebar is still loading).
    ensureDock();
    renderDock(opts);
    if (dockActive() || dockPending()) {
      box.style.display = "none";
      const l = document.getElementById("tocw-launcher");
      if (l) l.style.display = "none";
      if (dockActive() && state.dock.open && activeTab() === "bank") markBankSeen(state.bank);
      return;
    }
    // Settings is a FORM, and a poll rebuilding it mid-edit wipes whatever is half-typed,
    // snaps <details> shut and drops the caret — every few seconds. Preserving focus (as a
    // previous pass did) wasn't enough, because each input re-renders its value from
    // storage, so the in-progress text goes with it. The settings view shows no live data,
    // so a poll has nothing to contribute: skip it entirely and let the member's own
    // interactions drive the rebuild.
    if (state.settingsOpen && opts.background) return;
    // Fully hidden: leave only the floating "TO" launcher (tap it to bring the
    // panel back). Cheap early-out so the 1s render tick does no work while hidden.
    const launcher = document.getElementById("tocw-launcher");
    // The Bank tab on screen marks its requests seen (stops the launcher pulse).
    if (!state.hidden && !state.collapsed && !state.settingsOpen && !state.focus && activeTab() === "bank") {
      markBankSeen(state.bank);
    }
    // The War tab on screen: this war's NEW tag is seen.
    if (warTabOnScreen() && warIsNew()) {
      state.war.seenRoom = warRoomKey();
      gmSet(STORE.warSeenRoom, state.war.seenRoom);
    }
    updateLauncher();
    if (state.hidden) {
      box.style.display = "none";
      if (launcher) launcher.style.display = "";
      return;
    }
    box.style.display = "";
    if (launcher) launcher.style.display = "none";
    box.classList.toggle("collapsed", state.collapsed);
    // Collapsed uses the compact auto size; otherwise honor a saved resize.
    if (state.collapsed) {
      box.style.width = "";
      box.style.height = "";
      box.style.maxHeight = "";
    } else {
      applyPanelSize(box);
    }

    // Preserve the body's scroll position across the full innerHTML rebuild — otherwise
    // every poll (and any re-render) snaps the user back to the top mid-read. But when
    // the VIEW changes (main ↔ focus ↔ settings) start that view at the top instead.
    const viewKind = state.settingsOpen ? "settings" : state.focus ? "focus" : "main";
    const prevBody = box.querySelector(".tocw-body");
    const savedScroll = prevBody && viewKind === lastRenderView ? prevBody.scrollTop : 0;
    lastRenderView = viewKind;

    // Preserve focus and caret across the rebuild too. Without this a background poll
    // yanks the cursor out of whatever field is being typed in — which the inline schedule
    // form made unmissable, but which applied to every Settings input already.
    const activeEl = document.activeElement;
    const focusId = activeEl && activeEl.id && box.contains(activeEl) ? activeEl.id : null;
    let selStart = null;
    let selEnd = null;
    if (focusId) {
      // Reading selectionStart throws on some input types (number/range) — not fatal.
      try { selStart = activeEl.selectionStart; selEnd = activeEl.selectionEnd; } catch { /* no caret */ }
    }

    const cfg = settings();
    const event = state.watch?.event || state.signup?.event || null;
    const mode = panelMode();
    const chain = state.chain;
    const live = Boolean(chain?.active);
    const { stale } = chainStaleness();
    const warmup = chainWarmup();

    // Age the notice out. Stamping it here (rather than at each of the ~25 assignment
    // sites) means any code path that sets a notice gets the expiry for free.
    if (state.notice !== shownNotice) {
      shownNotice = state.notice;
      shownNoticeAt = Date.now();
    }
    if (state.notice && Date.now() - shownNoticeAt > NOTICE_TTL_MS) {
      state.notice = null;
      shownNotice = null;
    }
    const currentHits = chain?.current || 0;
    const remaining = chainRemaining();
    const bonus = nextBonus(currentHits);
    const previousBonus = BONUS_MILESTONES.filter((n) => n <= currentHits).pop() || 0;
    const bonusPct = bonus
      ? Math.max(0, Math.min(100, Math.round(((currentHits - previousBonus) / (bonus.target - previousBonus)) * 100)))
      : 0;
    const scheduledSeconds = event ? countdownTo(event.starts_at) : null;
    const { current, next } = currentAndNextShift();

    const vstat = scriptVersionState();
    state.scriptTooOld = vstat.tooOld;
    const versionAlert = vstat.tooOld
      ? `<div class="tocw-alert bad">Chain Watch v${VERSION} is out of date${vstat.latest ? ` (this faction needs v${escapeHtml(vstat.latest)}+)` : ""}. <a href="${UPDATE_URL}" target="_blank" rel="noreferrer noopener">Update the script</a> — actions are disabled until you do.</div>`
      : vstat.updateAvailable
        ? `<div class="tocw-alert">Chain Watch v${escapeHtml(vstat.latest)} is available (you have v${VERSION}). <a href="${UPDATE_URL}" target="_blank" rel="noreferrer noopener">Update</a>.</div>`
        : "";

    box.innerHTML = `
      <div class="tocw-head" id="tocw-drag-handle" title="Drag to move Chain Watch">
        <div class="tocw-pills">
          <span class="tocw-pill ${warmup ? "warn" : live && !stale ? "ok" : "warn"}" ${warmup ? `title="Chain warm-up — ${CHAIN_WARMUP_HITS} hits are needed inside the timer before this counts as a chain"` : ""}>${warmup ? "WARM-UP" : live ? "LIVE" : "SCHEDULED"}</span>
          ${stale
            ? `<span class="tocw-pill bad" title="The chain snapshot hasn't been confirmed recently — these numbers may not match Torn">STALE</span>`
            : needsKey()
              ? `<span class="tocw-pill warn" title="No Torn API key set — the chain HUD, names and signups all need one">NO KEY</span>`
              : state.liveSource === "torn"
                ? `<span class="tocw-pill ok" title="${escapeHtml(timerSourceLabel())}">TORN LIVE</span>`
                : state.liveSource === "cache"
                  ? `<span class="tocw-pill warn" title="Your own Torn read failed, so this is the Overseer cache — it lags and can't resolve names. A fallback, not a mode.">CACHED</span>`
                  : `<span class="tocw-pill" title="Waiting on the first successful read">SITE SYNC</span>`}
        </div>
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;">
          <div style="min-width:0;">
            <div class="tocw-title">Chain Watch</div>
            <div class="tocw-muted tocw-subtitle">v${VERSION} - ${event ? escapeHtml(event.title) : "No chain scheduled"}</div>
            <div class="tocw-cstatus">${live
              ? `<span class="tocw-cstatus-timer ${timerUrgencyClass(remaining)}" id="tocw-ctimer">${duration(remaining)}</span> <span class="tocw-muted">· ${chain.current} hit${chain.current === 1 ? "" : "s"}${stale ? " · stale" : ""}</span>`
              : event
                ? `<span class="tocw-muted">Starts in ${duration(scheduledSeconds)}</span>`
                : `<span class="tocw-muted">No chain scheduled</span>`}</div>
          </div>
          <div style="display:flex;gap:6px;align-items:flex-start;flex-shrink:0;">
            <button id="tocw-focus" class="small ${state.focus ? "on" : ""}" title="${state.focus ? "Exit focus (full panel)" : "Focus mode — giant timer only"}" aria-label="Toggle focus mode">⛶</button>
            <button id="tocw-alarm" class="small ${state.alarm ? "on" : ""}" title="${state.alarm ? "Watcher alarms ON — click to mute" : "Turn on watcher alarms (drop timer + your shift)"}" aria-label="Toggle alarms">${state.alarm ? "🔔" : "🔕"}</button>
            <button id="tocw-collapse" class="small" title="${state.collapsed ? "Expand the panel" : "Minimize to the header"}">${state.collapsed ? "Open" : "Min"}</button>
            ${dockMounted() ? `<button id="tocw-dock-btn" class="small" title="Dock in Torn's sidebar" aria-label="Dock in Torn's sidebar">Dock</button>` : ""}
            <button id="tocw-hide" class="small" title="${dockMounted() ? "Close — back to the sidebar bar" : "Hide — reopen with the TO button"}" aria-label="Hide panel">✕</button>
          </div>
        </div>
      </div>
      <div class="tocw-body">
        ${state.error ? `<div class="tocw-alert bad">${escapeHtml(state.error)}</div>` : ""}
        ${state.notice ? `<div class="tocw-alert">${escapeHtml(state.notice)}</div>` : ""}
        ${state.settingsOpen ? renderSettingsBody() : state.focus ? renderFocus(chain, remaining, live, event, scheduledSeconds) : activeTab() === "war" ? `
        ${versionAlert}
        ${renderTabs()}
        ${renderWarTab()}
        <div class="tocw-actions">
          <button id="tocw-war-refresh" class="primary" ${state.war.inFlight ? "disabled" : ""}>${state.war.inFlight ? "Loading" : "Refresh"}</button>
          <a class="tocw-wr-btn" href="${OVERSEER_WAR_URL}" target="_blank" rel="noreferrer noopener">Open on site ↗</a>
          <button id="tocw-settings">Settings</button>
        </div>
        ` : activeTab() === "bank" ? `
        ${versionAlert}
        ${renderTabs()}
        ${renderBankTab()}
        <div class="tocw-actions">
          <button id="tocw-bank-refresh" class="primary" ${state.bank.loading ? "disabled" : ""}>${state.bank.loading ? "Loading" : "Refresh"}</button>
          <button id="tocw-settings">Settings</button>
        </div>
        ` : `
        ${versionAlert}
        ${renderTabs()}
        ${needsKey()
          ? renderKeyGate()
          : mode === "token"
            ? (state.signup?.needs_verification
                ? `<div class="tocw-alert">Verifying you against Torn — if this persists, your key may not have faction access.</div>`
                : `<div class="tocw-alert">Viewing via link${event ? ` — ${escapeHtml(event.title)}` : ""} — verified with your key.</div>`)
            : !cfg.sessionToken
              ? (connectError
                  ? `<div class="tocw-alert bad">Your key was rejected by the Overseer site: ${escapeHtml(connectError)}
                      <button id="tocw-connect-retry" class="small" style="margin-top:6px;">Try again</button></div>`
                  : `<div class="tocw-alert">Verifying your key with the Overseer site…</div>`)
              : ""}
        ${renderStaleLink()}
        ${renderChainStale()}
        ${renderAccessHint()}
        ${renderChainSummary()}
        ${renderWarPill()}
        ${renderWatchBanner()}
        ${renderCoverage()}
        ${renderScheduleForm()}
        ${renderSlotActionForm()}
        ${live ? renderLive(chain, remaining, bonus, bonusPct, current, next) : renderScheduled(event, scheduledSeconds)}
        ${renderShifts()}
        ${renderAbsence()}
        <div class="tocw-actions">
          <button id="tocw-refresh" class="primary" ${state.loading ? "disabled" : ""}>${state.loading ? "Loading" : "Refresh"}</button>
          <button id="tocw-copy">Copy</button>
          <button id="tocw-settings">Settings</button>
        </div>
        <div class="tocw-muted" style="text-align:center;">No auto attacks</div>
        `}
      </div>
      <div id="tocw-resize" title="Drag to resize"></div>
    `;

    // Restore the pre-rebuild scroll position (content height is stable poll-to-poll).
    if (savedScroll > 0) {
      const newBody = box.querySelector(".tocw-body");
      if (newBody) newBody.scrollTop = savedScroll;
    }
    if (focusId) {
      const again = document.getElementById(focusId);
      if (again) {
        again.focus();
        if (selStart != null) {
          try { again.setSelectionRange(selStart, selEnd); } catch { /* no caret to restore */ }
        }
      }
    }

    document.getElementById("tocw-focus")?.addEventListener("click", () => {
      state.focus = !state.focus;
      gmSet(STORE.focus, state.focus);
      render();
    });
    document.getElementById("tocw-alarm")?.addEventListener("click", () => {
      state.alarm = !state.alarm;
      gmSet(STORE.alarm, state.alarm);
      if (state.alarm) {
        primeAudio(); // this click is the user gesture that unlocks audio
        if (state.alarmSound) beep(1);
        state.notice = "Watcher alarms on — you'll be alerted near the drop and at your shift.";
      } else {
        state.notice = "Watcher alarms muted.";
      }
      render();
    });
    document.getElementById("tocw-collapse")?.addEventListener("click", () => {
      state.collapsed = !state.collapsed;
      gmSet(STORE.collapsed, state.collapsed);
      render();
    });
    document.getElementById("tocw-dock-btn")?.addEventListener("click", () => dockBack(true));
    document.getElementById("tocw-hide")?.addEventListener("click", () => {
      // With the sidebar bar there, closing the panel docks it (collapsed) instead.
      if (dockMounted()) return dockBack(false);
      state.hidden = true;
      gmSet(STORE.hidden, true);
      render();
    });
    document.getElementById("tocw-refresh")?.addEventListener("click", () => void refreshAll(true));
    document.getElementById("tocw-force-refresh")?.addEventListener("click", () => {
      state.tornFailCount = 0; // a manual retry clears the backoff
      void refreshAll(true);
    });
    document.getElementById("tocw-link-clear")?.addEventListener("click", () => clearSignupLink());
    document.getElementById("tocw-slot-cancel")?.addEventListener("click", () => closeSlotAction());
    document.getElementById("tocw-slot-confirm")?.addEventListener("click", () => void submitSlotAction());
    document.getElementById("tocw-slot-search")?.addEventListener("input", (e) => {
      // Re-render to refilter, keeping the caret (render() restores focus + selection).
      if (state.slotAction) state.slotAction.query = String(e.target.value);
      render();
    });
    for (const pick of box.querySelectorAll("[data-tocw-pick]")) {
      pick.addEventListener("click", () => void submitSlotAction(pick.getAttribute("data-tocw-pick")));
    }
    document.getElementById("tocw-sched-save")?.addEventListener("click", () => void submitScheduleForm());
    document.getElementById("tocw-sched-cancel")?.addEventListener("click", () => {
      captureScheduleForm(); // keep the draft text in case they reopen it
      state.scheduleOpen = false;
      state.scheduleForm.error = null;
      render();
    });
    // Mirror typing into state on the way out of each field, so the next poll's re-render
    // restores it rather than blanking the form mid-entry.
    for (const id of ["tocw-sched-title", "tocw-sched-start", "tocw-sched-hours"]) {
      document.getElementById(id)?.addEventListener("input", captureScheduleForm);
    }
    document.getElementById("tocw-copy")?.addEventListener("click", () => void copySummary());
    document.getElementById("tocw-summary-dismiss")?.addEventListener("click", () => {
      state.chainSummary = null;
      render();
    });
    const openSettings = (focusKey = false) => {
      state.settingsOpen = true;
      if (focusKey) state.settingsExpandConnection = true;
      render();
      if (!focusKey) return;
      const key = document.getElementById("tocw-set-torn-key");
      if (key) {
        key.focus();
        key.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    };
    document.getElementById("tocw-settings")?.addEventListener("click", () => openSettings());
    for (const tabBtn of box.querySelectorAll("[data-tocw-tab]")) {
      tabBtn.addEventListener("click", () => setTab(tabBtn.getAttribute("data-tocw-tab")));
    }
    wireWar(box);
    document.getElementById("tocw-war-pill")?.addEventListener("click", () => setTab("war"));
    document.getElementById("tocw-bank-refresh")?.addEventListener("click", () => void loadBank(true));
    document.getElementById("tocw-bank-amount")?.addEventListener("input", (e) => { state.bank.amount = e.target.value; });
    document.getElementById("tocw-bank-online")?.addEventListener("change", (e) => { state.bank.online = Boolean(e.target.checked); });
    document.getElementById("tocw-bank-note")?.addEventListener("input", (e) => { state.bank.note = e.target.value; });
    for (const q of box.querySelectorAll("[data-tocw-bank-quick]")) {
      q.addEventListener("click", () => { state.bank.amount = q.getAttribute("data-tocw-bank-quick"); render(); });
    }
    document.getElementById("tocw-bank-request")?.addEventListener("click", () => void bankRequest());
    document.getElementById("tocw-bank-cancel")?.addEventListener("click", () => void bankCancel());
    for (const c of box.querySelectorAll("[data-tocw-bank-claim]")) {
      c.addEventListener("click", () => void bankClaim(Number(c.getAttribute("data-tocw-bank-claim"))));
    }
    for (const c of box.querySelectorAll("[data-tocw-bank-unclaim]")) {
      c.addEventListener("click", () => void bankUnclaim(Number(c.getAttribute("data-tocw-bank-unclaim"))));
    }
    document.getElementById("tocw-connect-retry")?.addEventListener("click", () => {
      retryConnectNow();
      void refreshAll(true);
    });
    // The key gate lands you ON the key field: expanded and focused, rather than at the
    // top of a long form with the one field you need collapsed out of sight at the bottom.
    document.getElementById("tocw-key-setup")?.addEventListener("click", () => openSettings(true));
    document.getElementById("tocw-hit-setup")?.addEventListener("click", () => openSettings());
    document.getElementById("tocw-hit-next")?.addEventListener("click", () => hitNextTarget());
    document.getElementById("tocw-absence-out")?.addEventListener("click", () => void reportOut());
    document.getElementById("tocw-absence-in")?.addEventListener("click", () => void reportIn());
    for (const btn of box.querySelectorAll("[data-tocw-action]")) {
      btn.addEventListener("click", () => void handleAction(btn));
    }
    bindDrag(box);
    bindResize(box);
    if (state.settingsOpen) wireSettings();
  }

  function renderScheduled(event, seconds) {
    const canManage = Boolean(state.watch?.viewer?.can_manage);
    return `
      <div class="tocw-card">
        <div class="tocw-card-title">${event ? "Next scheduled chain" : "No scheduled chain"}</div>
        <div class="tocw-big" id="tocw-timer">${event ? `Starts in ${duration(seconds)}` : "--"}</div>
        <div class="tocw-muted">${event ? `${escapeHtml(event.title)} - ${tctTime(event.starts_at, true)}` : "Ask a chain-watch manager to schedule one."}</div>
        ${event && event.status === "draft" && canManage
          ? `<div class="tocw-muted" style="margin-top:6px;">Draft — <a href="https://${OVERSEER_HOST}/faction/chains" target="_blank" rel="noreferrer noopener">publish it &amp; mint the signup link on the site ↗</a></div>`
          : ""}
        ${canManage ? `<button class="small" data-tocw-action="schedule" style="margin-top:8px;">Schedule chain (draft)</button>` : ""}
      </div>
    `;
  }

  // Personal watcher banner: "you're on watch now — ends in X" or "your shift starts
  // in X". Shown above the chain HUD in every mode so a watcher always knows their
  // status at a glance. The countdown element is updated in place each second by tick().
  function renderWatchBanner() {
    const { active, next } = viewerShiftStatus();
    if (active) {
      const ends = Math.max(0, Math.floor((new Date(active.end).getTime() - Date.now()) / 1000));
      return `<div class="tocw-watch-banner on">
        <span>🟢 You're on watch now${active.role === "backup" ? " (backup)" : ""}</span>
        <span>ends in <span class="tocw-shift-time" id="tocw-shift-timer">${duration(ends)}</span></span>
      </div>`;
    }
    if (next) {
      return `<div class="tocw-watch-banner soon">
        <span>⏰ Your ${next.role === "backup" ? "backup " : ""}shift</span>
        <span>starts in <span class="tocw-shift-time" id="tocw-shift-timer">${duration(countdownTo(next.start))}</span></span>
      </div>`;
    }
    return "";
  }

  // ---- Whole-chain "I'm out" opt-out (mode-aware) -----------------------------
  // A verified member can flag they can't make THIS chain, with an optional reason.
  // Session mode writes chain-watch report_absence; token mode writes the same absence
  // through the public signup endpoint (session-verified). Leadership sees it WITH the
  // reason on the Faction -> Chains tab; here we surface only who's out (names).
  function myAbsenceInfo() {
    if (panelMode() === "token") {
      const my = state.signup?.my_absence;
      return { out: Boolean(my), reason: my?.reason ?? null };
    }
    const vid = viewerId();
    const rows = Array.isArray(state.watch?.absences) ? state.watch.absences : [];
    const mine = vid != null ? rows.find((a) => Number(a.player_id) === vid && !a.cleared_at) : null;
    return { out: Boolean(mine), reason: mine?.reason ?? null };
  }

  // Who's out, as {id, name} — the id is what lets the name be resolved and linked. It was
  // being dropped here, which is why this list alone kept showing raw "ID 12345" even once
  // the rest of the panel had names.
  // Keyed off WHICH PAYLOAD is loaded rather than off panelMode, matching normalizedShifts
  // and coverageGaps. Mode and payload can briefly disagree (refreshAll nulls the inactive
  // one), and the payload is the thing actually being rendered.
  function absentMembers() {
    if (Array.isArray(state.signup?.absent)) {
      return state.signup.absent.map((a) => ({
        id: num(a?.id ?? a?.player_id),
        name: a?.name ?? a?.player_name ?? null,
      }));
    }
    const rows = Array.isArray(state.watch?.absences) ? state.watch.absences : [];
    return rows.filter((a) => !a.cleared_at).map((a) => ({
      id: num(a?.player_id),
      name: a?.player_name ?? null,
    }));
  }

  function renderAbsence() {
    const mode = panelMode();
    if (mode === "none") return "";
    if (mode === "token" && state.signup?.needs_verification) return "";
    const event = state.watch?.event || state.signup?.event || null;
    if (!event) return "";
    const readOnly = mode === "token" ? Boolean(event.read_only) : watchEventReadOnly(event);
    if (readOnly) return "";
    const { out, reason } = myAbsenceInfo();
    const others = absentMembers();
    const othersLine = others.length
      ? `<div class="tocw-muted" style="margin-top:6px;">Out this chain (${others.length}): ${
          others.map((a) => profileLink(a.id, rosterName(a.id, a.name || `ID ${a.id ?? "?"}`))).join(", ")
        }</div>`
      : "";
    const control = out
      ? `<div class="tocw-watch-banner soon"><span>🚫 You're out for this chain${reason ? ` — "${escapeHtml(reason)}"` : ""}</span><button class="small" id="tocw-absence-in">I'm back in</button></div>`
      : `<div style="margin-top:8px;"><button class="small" id="tocw-absence-out">I can't make this chain</button></div>`;
    return `${control}${othersLine}`;
  }

  async function reportOut() {
    const raw = prompt("Can't make this chain? Add a reason for leadership (optional):");
    if (raw === null) return; // cancelled
    try {
      const reason = raw.trim();
      if (panelMode() === "token") {
        const session = await ensureVerifiedSession();
        state.signup = await callSignup("report_absence", { reason }, session);
      } else {
        state.watch = await callFunction("chain-watch", { action: "report_absence", reason });
      }
      state.error = null;
      state.notice = "You're marked out for this chain — leadership can see it.";
      render();
    } catch (e) {
      state.error = e.message || "Couldn't update your status.";
      render();
    }
  }

  async function reportIn() {
    try {
      if (panelMode() === "token") {
        const session = await ensureVerifiedSession();
        state.signup = await callSignup("clear_absence", {}, session);
      } else {
        state.watch = await callFunction("chain-watch", { action: "clear_absence" });
      }
      state.error = null;
      state.notice = "You're back in for this chain.";
      render();
    } catch (e) {
      state.error = e.message || "Couldn't update your status.";
      render();
    }
  }

  // Upcoming shifts (current + future) with NO main watcher assigned — the gaps that
  // silently drop a chain. Works across the session and token payload shapes.
  function coverageGaps() {
    const now = Date.now();
    return allShifts()
      .filter((s) => new Date(s.end).getTime() > now && !s.main.filled)
      .map((s) => s.start);
  }

  function renderCoverage() {
    const gaps = coverageGaps();
    if (!gaps.length) return "";
    const shown = gaps.slice(0, 4).map((iso) => tctTime(iso).replace(" TCT", "")).join(", ");
    const more = gaps.length > 4 ? ` +${gaps.length - 4}` : "";
    return `<div class="tocw-alert bad">⚠️ ${gaps.length} unmanned shift${gaps.length > 1 ? "s" : ""} ahead — ${shown}${more} TCT. Fill the gaps or the chain can drop.</div>`;
  }

  // Post-chain recap, shown once a chain ends (until dismissed or the next one starts).
  function renderChainSummary() {
    const s = state.chainSummary;
    if (!s || state.chain?.active) return "";
    return `
      <div class="tocw-card" style="border-color:#2f7d55;">
        <div class="tocw-card-title">🎉 Chain ended</div>
        <div><strong>${s.totalHits.toLocaleString()}</strong> hits${s.yourHits ? ` · You: <strong>${s.yourHits.toLocaleString()}</strong> hits, ${Math.round(s.yourRespect).toLocaleString()} respect` : ""}</div>
        <button class="small" id="tocw-summary-dismiss" style="margin-top:8px;">Dismiss</button>
      </div>
    `;
  }

  // Recent hit pace (your rate, the faction's total rate, and the per-hitter average),
  // computed from the direct-Torn attack sample. Reworded per feedback: it never implies
  // an individual "bonus ETA" — the bonus is a faction milestone, shown separately.
  function renderHitPace(attacks) {
    const p = attacks?.pace;
    if (!p) return "";
    const fmt = (n) => (n == null ? "—" : n.toFixed(1));
    const you = p.you != null ? `You <strong>${fmt(p.you)}</strong>/min` : "";
    return `
      <div class="tocw-card">
        <div class="tocw-card-title">Hit pace <span class="tocw-muted">(recent)</span></div>
        ${you ? `<div style="font-size:15px;">${you}</div>` : ""}
        <div class="tocw-muted">Faction ${fmt(p.faction)}/min total · avg ${fmt(p.avg)}/min across ${p.hitters} hitter${p.hitters === 1 ? "" : "s"}</div>
      </div>
    `;
  }

  // A pasted signup link pins the panel to ONE event forever — panelMode() stays "token"
  // for as long as the token is stored, so a link minted for last week's chain keeps
  // showing that sheet while the faction runs a new one. That's why "clear the link in
  // Settings" became the standing workaround; surface it in the panel instead, one click,
  // where the member actually notices the mismatch.
  function signupLinkExpired() {
    if (panelMode() !== "token") return false;
    const event = state.signup?.event;
    if (!event) return false;
    // "frozen" is the finalized-archive phase renderSignupShifts already keys off; read_only
    // is the flag renderAbsence uses. Either means this sheet can no longer be the live one.
    if (event.read_only || event.phase === "frozen") return true;
    const shifts = allShifts();
    if (!shifts.length) return false;
    const lastEnd = shifts.reduce((max, s) => Math.max(max, new Date(s.end).getTime() || 0), 0);
    // An hour's grace so a chain running past its last scheduled slot isn't declared over.
    return lastEnd > 0 && Date.now() - lastEnd > 3600000;
  }

  function renderStaleLink() {
    if (!signupLinkExpired()) return "";
    const title = state.signup?.event?.title;
    return `<div class="tocw-alert bad">This signup link is for a finished chain${title ? ` (${escapeHtml(title)})` : ""}, so the shifts below are last chain's — not your faction's current one.
      <button id="tocw-link-clear" class="small" style="margin-top:6px;">Switch to my faction's current chain</button></div>`;
  }

  // Drop the pinned signup link and fall back to session mode (the faction's live event).
  function clearSignupLink(notice) {
    gmSet(STORE.signupToken, "");
    state.signup = null;
    state.notice = notice || "Signup link cleared — showing your faction's current chain.";
    void refreshAll(true);
  }

  // The panel's honesty valve: when the chain snapshot hasn't been confirmed recently,
  // say so plainly instead of letting a frozen hit count sit under a LIVE badge. This is
  // the state members were hitting and describing as "the panel desynced from the chain".
  function renderChainStale() {
    const { ageMs, stale } = chainStaleness();
    if (!stale) return "";
    const secs = Math.round(ageMs / 1000);
    const how = secs >= 120 ? `${Math.round(secs / 60)}m` : `${secs}s`;
    // Name only what's actually suspect. Desktop keeps a true drop timer off Torn's chain
    // bar; mobile/PDA keeps a true hit count off the same bar (it has no countdown). Telling
    // a watcher their timer is unreliable when it isn't is its own kind of desync.
    const timerOk = sidebarTimerLive();
    const hitsOk = sidebarHitsLive();
    const what = timerOk && hitsOk
      ? "some details below may lag (hits and drop timer are being read from Torn's own chain bar)"
      : timerOk
        ? "the hit count below may not match Torn (the drop timer is being read from Torn's own chain bar)"
        : hitsOk
          ? "the drop timer below may not match Torn (the hit count is being read from Torn's own chain bar)"
          : "the hits and drop timer below may not match Torn";
    const why = state.rateLimited
      ? "Torn is rate-limiting your account (error 5). The 100 requests/minute limit is per account, not per key, so it's shared with every other Torn script you run — a second key won't help. Close spare torn.com windows or pause another script; the panel is backing off and will recover on its own."
      : state.chainStaleError?.message
        ? escapeHtml(state.chainStaleError.message)
        : "The live chain read isn't coming back.";
    return `<div class="tocw-alert bad">Chain data is <strong>${how} old</strong> — ${what}. ${why}
      <button id="tocw-force-refresh" class="small" style="margin-top:6px;">Retry now</button></div>`;
  }

  // Every path into this panel needs a Torn key, and has done since verify-to-view landed
  // server-side: chain-signup answers a keyless caller with only { needs_verification: true }
  // — no sheet, no roster, no live data — and a site session can only be minted FROM a key.
  // The panel used to imply otherwise ("…or paste a chain-watch signup link there") and to
  // badge itself CACHED / SITE SYNC as though a keyless mode worked. Those backend blocks
  // are real, but they are a FALLBACK for when your own Torn call fails, not a way in.
  function needsKey() {
    return !settings().tornKey;
  }

  function renderKeyGate() {
    if (!needsKey()) return "";
    const hasLink = Boolean(settings().signupToken);
    return `
      <div class="tocw-card" style="border-color:#67420c;">
        <div class="tocw-card-title">⚙️ Add your Torn API key to start</div>
        <div class="tocw-muted">
          Chain Watch reads the live chain, hit count, watcher names and online status straight
          from Torn with your own key — that's what makes the drop timer match the game. The key
          also proves you're in the faction, which the chain sheet requires before it will show
          any shifts at all${hasLink ? " (your signup link is saved and opens as soon as the key is in)" : ""}.
        </div>
        <div class="tocw-muted" style="margin-top:6px;">
          A <strong>Limited-access</strong> key with faction access is enough. It's stored only in
          your userscript manager — the Overseer backend never keeps a copy.
        </div>
        <button id="tocw-key-setup" class="small" style="margin-top:8px;">Open Settings</button>
      </div>
    `;
  }

  // A key that EXISTS but can't read the faction is the realistic failure now that a key is
  // required — it's the difference between "you're not set up" and "you're set up wrong".

  // ---- Panel tabs ---------------------------------------------------------------------
  // v0.34.0 removed the Leadership tab: flags and warnings live on the site
  // (Members → Flags). Bank needs a site session (every member with one).
  function hasBank() {
    return Boolean(settings().sessionToken) && panelMode() === "session";
  }

  function availableTabs() {
    const tabs = ["chain"];
    if (warRoomOpen()) tabs.push("war");
    if (hasBank()) tabs.push("bank");
    return tabs;
  }

  function activeTab() {
    return availableTabs().includes(state.tab) ? state.tab : "chain";
  }

  function setTab(tab) {
    state.tab = ["bank", "war"].includes(tab) ? tab : "chain";
    gmSet(STORE.tab, state.tab);
    if (state.tab === "war") {
      state.war.loadedAt = 0; // poll now, not in up to 8s
      state.war.triedAt = 0;
      state.war.blockedUntil = 0; // you opened it: ask again even after a refusal
      state.war.scoreAt = 0;
    }
    if (state.tab === "bank") void loadBank(false);
    render();
  }

  const TAB_LABELS = { chain: "Chain", war: "War", bank: "Bank" };

  function renderTabs() {
    const tabs = availableTabs();
    if (tabs.length < 2) return "";
    const tab = activeTab();
    const openCount = bankOpenRequests(state.bank).length;
    const count = (t) => (t === "bank" ? openCount : 0);
    return `<div class="tocw-tabs" role="tablist" aria-label="Chain Watch sections" style="grid-template-columns:repeat(${tabs.length},minmax(0,1fr));">
      ${tabs.map((t) => `<button class="small ${tab === t ? "on" : ""}" role="tab" aria-selected="${tab === t}" data-tocw-tab="${t}">${TAB_LABELS[t]}${t === "war" && warIsNew() ? ` <span class="tocw-tab-count war">NEW</span>` : count(t) > 0 ? ` <span class="tocw-tab-count">${count(t)}</span>` : ""}</button>`).join("")}
    </div>`;
  }

  const WARNING_LABELS = { checkin: "Friendly check-in", formal: "Formal warning", final: "Final warning" };

  function agoText(iso, nowMs = Date.now()) {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return "";
    const mins = Math.max(0, Math.floor((nowMs - t) / 60000));
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return `${Math.floor(hrs / 24)}d ago`;
  }

  // ---- WO-36: fill Torn's compose page from an Overseer warning draft ---------------
  // The site's "Open in Torn" link is messages.php#/p=compose&XID=<id>&ovw=<draft>.
  // The draft id is single-use and only redeemable by the leader who created it; the
  // text comes from Overseer, is inserted as TEXT (never HTML), and the script never
  // presses Send — it only notices when YOU do, to mark the warning sent.

  function parseOvwToken(hash) {
    const m = /[#&?]ovw=([^&]+)/.exec(String(hash || ""));
    if (!m) return null;
    let t;
    try { t = decodeURIComponent(m[1]); } catch { return null; }
    return /^[A-Za-z0-9._-]{20,200}$/.test(t) ? t : null;
  }

  function stripOvw(hash) {
    return String(hash || "").replace(/&ovw=[^&]*/, "").replace(/([#?])ovw=[^&]*&?/, "$1");
  }

  function recipientMatches(value, memberId) {
    return String(value || "").includes(`[${memberId}]`);
  }

  function bodyLines(text) {
    return String(text || "").replace(/\r\n/g, "\n").split("\n");
  }

  function waitFor(fn, timeoutMs = 15000, stepMs = 200) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        let v = null;
        try { v = fn(); } catch { v = null; }
        if (v) return resolve(v);
        if (Date.now() - started > timeoutMs) return resolve(null);
        setTimeout(tick, stepMs);
      };
      tick();
    });
  }

  function composeBanner(form, cls, text, buttons = []) {
    let banner = document.getElementById("tocw-compose-banner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "tocw-compose-banner";
      banner.setAttribute("role", "status");
      form.parentNode.insertBefore(banner, form);
    }
    banner.className = cls || "";
    banner.textContent = "";
    const span = document.createElement("span");
    span.textContent = text;
    span.style.flex = "1 1 240px";
    banner.appendChild(span);
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = b.label;
      if (b.primary) btn.className = "primary";
      btn.addEventListener("click", b.onClick, { once: true });
      banner.appendChild(btn);
    }
    return banner;
  }

  // The page's own Event constructor, so the editor's listeners accept it.
  function fire(el, type) {
    const View = el.ownerDocument?.defaultView || window;
    el.dispatchEvent(new View.Event(type, { bubbles: true }));
  }

  function setNativeValue(input, value) {
    const proto = Object.getPrototypeOf(input);
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    fire(input, "input");
    fire(input, "change");
  }

  function fillEditor(editor, text) {
    editor.focus();
    const lines = bodyLines(text);
    let ok = false;
    try {
      document.execCommand("selectAll", false);
      document.execCommand("delete", false);
      ok = true;
      lines.forEach((line, i) => {
        if (i > 0) ok = document.execCommand("insertParagraph", false) && ok;
        if (line) ok = document.execCommand("insertText", false, line) && ok;
      });
    } catch {
      ok = false;
    }
    // Fallback when the editor ignores execCommand: plain <p> text nodes, then tell it.
    if (!ok || editor.textContent.replace(/\s+/g, "") !== text.replace(/\s+/g, "")) {
      editor.textContent = "";
      for (const line of lines) {
        const p = document.createElement("p");
        if (line) p.textContent = line;
        else p.appendChild(document.createElement("br"));
        editor.appendChild(p);
      }
      fire(editor, "input");
    }
  }

  let composeRunning = false;

  async function runComposeFill() {
    if (composeRunning) return;
    const token = parseOvwToken(location.hash);
    if (!token) return;
    composeRunning = true;
    try {
      const form = await waitFor(() => document.getElementById("editor-form"));
      if (!form) return;
      const subject = await waitFor(() => form.querySelector('input[name="subject"]'));
      const editor = await waitFor(() => form.querySelector('[contenteditable="true"]'));
      if (!subject || !editor) {
        composeBanner(form, "bad", "Overseer couldn't find Torn's message box. Copy the message from Overseer instead.");
        return;
      }
      // One-time link: drop it from the address bar so a reload never retries it.
      try { history.replaceState(null, "", location.pathname + location.search + stripOvw(location.hash)); } catch { /* ignore */ }
      if (!settings().sessionToken && !settings().tornKey) {
        composeBanner(form, "warn", "Connect Chain Watch (Settings → your Torn key) to fill Overseer messages. You can still Copy it from Overseer.");
        return;
      }
      composeBanner(form, "", "Loading your message from Overseer…");
      let warning;
      try {
        await ensureVerifiedSession();
        const res = await callFunction("chain-watch", { action: "warning_draft_get", draft: token });
        warning = res?.warning;
      } catch (error) {
        composeBanner(form, "bad", error?.message || "Couldn't load the message from Overseer.");
        return;
      }
      if (!warning) {
        composeBanner(form, "bad", "Couldn't load the message from Overseer.");
        return;
      }
      const to = form.querySelector('input[name="sendto"]');
      const toOk = await waitFor(() => recipientMatches(to?.value, warning.member_id), 3000);
      if (!toOk) {
        composeBanner(form, "bad", `This message is for ${warning.member_name} [${warning.member_id}], but the To box says someone else. Nothing was filled.`);
        return;
      }
      const prevSubject = subject.value;
      const prevBody = editor.innerHTML;
      const label = WARNING_LABELS[warning.template] || "Warning";
      const doFill = () => {
        setNativeValue(subject, String(warning.subject || "").slice(0, 50));
        fillEditor(editor, String(warning.body || ""));
        composeBanner(form, "ok", `Filled from Overseer · ${label} to ${warning.member_name}. Read it over, then press Send — Overseer logs it as sent.`, [
          { label: "Undo fill", onClick: () => {
            setNativeValue(subject, prevSubject);
            editor.innerHTML = prevBody;
            fire(editor, "input");
            composeBanner(form, "", "Fill undone. Your earlier text is back.");
          } },
        ]);
        watchSend(form, token, warning);
      };
      if (editor.textContent.trim().length > 0) {
        composeBanner(form, "warn", "The message box already has text in it. Replace it with the Overseer message?", [
          { label: "Replace", primary: true, onClick: doFill },
          { label: "Keep mine", onClick: () => composeBanner(form, "", "Kept your text. The Overseer message wasn't filled.") },
        ]);
      } else {
        doFill();
      }
    } finally {
      composeRunning = false;
    }
  }

  function watchSend(form, token, warning) {
    const send = [...form.querySelectorAll("button")].find((b) => b.textContent.trim().toLowerCase() === "send");
    if (!send) return;
    send.addEventListener("click", async () => {
      try {
        await callFunction("chain-watch", { action: "warning_mark_sent", draft: token });
        composeBanner(form, "ok", `Logged on Overseer: ${WARNING_LABELS[warning.template] || "Warning"} sent to ${warning.member_name}.`);
      } catch (error) {
        composeBanner(form, "warn", `Sent on Torn, but Overseer couldn't log it: ${error?.message || "try again later"}.`);
      }
    }, { once: true });
  }


  // ---- WO-36: Bank tab ---------------------------------------------------------
  // The member's own faction-vault request — the same request /bank and the site
  // make (member-bank), so the banker ping, the one-open rule and Torn-verified
  // completion are all shared. Bankers (Discord banker role, checked server-side
  // through the linked Discord account) and leadership also see the queue; only
  // bankers can Claim, and a claim edits the banker card in Discord.

  // v0.33.0: the optional note's cap — the server's 200 (migration 0259).
  const BANK_NOTE_MAX = 200;

  const BANK_STATUS = { open: "Waiting", claimed: "Claimed", partial: "Part paid", fulfilled: "Paid", cancelled: "Cancelled", expired: "Expired" };

  function money(n) {
    const v = Number(n);
    return Number.isFinite(v) ? `$${Math.round(v).toLocaleString("en-US")}` : "—";
  }

  function renderBankTab() {
    const B = state.bank;
    const st = B.status;
    if (!st) {
      if (!B.loading && !B.error && IS_BROWSER) setTimeout(() => void loadBank(false), 0);
      return `${B.error ? `<div class="tocw-alert bad">${escapeHtml(B.error)}</div>` : ""}<div class="tocw-muted">${B.loading ? "Loading…" : "—"}</div>`;
    }
    const notice = B.notice ? `<div class="tocw-alert">${escapeHtml(B.notice)}</div>` : "";
    const error = B.error ? `<div class="tocw-alert bad">${escapeHtml(B.error)}</div>` : "";
    if (!st.enabled) {
      return `${error}<div class="tocw-card"><div class="tocw-card-title">Withdraw from faction vault</div><div class="tocw-muted">Your faction hasn't turned on banking through the Overseer Discord bot yet.</div></div>`;
    }
    const open = st.open;
    const mine = open
      ? `<div class="tocw-bank-row mine">
          <div style="display:flex;justify-content:space-between;gap:8px;"><strong>${money(open.amount)}</strong><span class="tocw-pill ${open.status === "open" ? "warn" : "ok"}">${escapeHtml(BANK_STATUS[open.status] || open.status)}</span></div>
          <div class="tocw-muted">${open.status === "open" ? "Bankers pinged on Discord." : `Claimed by ${escapeHtml(open.claimedBy || open.claimedByName || "a banker")} — it lands in your Torn events.`}${open.mustBeOnline ? " · only while you're online" : ""}</div>
          ${open.note ? `<div class="tocw-bank-note"><span class="tocw-muted">Your note:</span> ${escapeHtml(open.note)}</div>` : ""}
          ${open.status === "open" ? `<div><button id="tocw-bank-cancel" class="small" ${B.busy ? "disabled" : ""}>Cancel request</button></div>` : ""}
        </div>`
      : `<label class="tocw-muted" for="tocw-bank-amount">Amount</label>
        <input id="tocw-bank-amount" value="${escapeHtml(B.amount)}" placeholder="e.g. 25m or 25,000,000" autocomplete="off" />
        <div style="display:flex;gap:6px;">
          <button class="small" data-tocw-bank-quick="10m">10m</button>
          <button class="small" data-tocw-bank-quick="50m">50m</button>
          <button class="small" data-tocw-bank-quick="all">All</button>
        </div>
        <label style="display:flex;align-items:center;gap:6px;"><input type="checkbox" id="tocw-bank-online" ${B.online ? "checked" : ""}/> Only send while I'm online</label>
        <label class="tocw-muted" for="tocw-bank-note">Note for the bankers (optional)</label>
        <textarea id="tocw-bank-note" rows="2" maxlength="${BANK_NOTE_MAX}" placeholder="e.g. what it's for, or when you need it">${escapeHtml(B.note)}</textarea>
        <button id="tocw-bank-request" class="primary" ${B.busy ? "disabled" : ""}>Request</button>
        <div class="tocw-muted">Pings your faction's bankers on Discord. One request at a time.</div>`;
    const history = Array.isArray(st.history) && st.history.length > 0
      ? `<div class="tocw-card"><div class="tocw-card-title">My recent requests</div>
          <div style="display:flex;flex-direction:column;gap:5px;">${st.history.map((h) => `<div style="display:flex;justify-content:space-between;gap:8px;">
            <span>${money(h.paid_amount && h.paid_amount > 0 ? h.paid_amount : h.amount)}</span>
            <span class="tocw-muted">${escapeHtml(BANK_STATUS[h.status] || h.status)}${h.claimed_by_name && h.status === "fulfilled" ? ` · ${escapeHtml(h.claimed_by_name)}` : ""} · ${escapeHtml(agoText(h.created_at))}</span>
          </div>`).join("")}</div></div>`
      : "";
    return `${error}${notice}
      <div class="tocw-card" style="display:flex;flex-direction:column;gap:7px;">
        <div class="tocw-card-title">Withdraw from faction vault</div>
        <div><span class="tocw-muted">Your balance</span> <strong>${st.balance == null ? "—" : money(st.balance)}</strong></div>
        ${mine}
      </div>
      ${renderBankQueue()}
      ${history}`;
  }

  function renderBankQueue() {
    const q = state.bank.queue;
    if (!q || !q.canView) return "";
    const rows = Array.isArray(q.requests) ? q.requests : [];
    const list = rows.length === 0
      ? `<div class="tocw-muted">No open requests.</div>`
      : rows.map((r) => {
        const short = r.balance_at_request != null && r.balance_at_request < r.owed;
        const hold = r.must_be_online && r.online === false;
        // v0.30.3: the claimer can hand a claimed request back (not a part-paid one —
        // money is already in flight there, and the backend refuses it).
        const unclaim = r.claimed_by_me && r.status === "claimed" && q.banker
          ? ` <button class="small" data-tocw-bank-unclaim="${r.id}" ${state.bank.busy ? "disabled" : ""} title="Put it back in the queue for another banker">Unclaim</button>`
          : "";
        const action = r.claimed_by_me && r.give_url
          ? `<a class="tocw-give" href="${escapeHtml(r.give_url)}">Give ${money(r.owed)} on Torn ↗</a>${unclaim}`
          : r.status === "open"
            ? (q.banker ? `<button class="small primary" data-tocw-bank-claim="${r.id}" ${state.bank.busy ? "disabled" : ""}>Claim</button>` : "")
            : `<span class="tocw-muted">Claimed by ${escapeHtml(r.claimed_by_name || "a banker")}</span>`;
        return `<div class="tocw-bank-row ${r.claimed_by_me ? "mine" : ""}">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">
            <span><span class="tocw-dot ${r.online ? "on" : ""}" aria-hidden="true"></span>${profileLink(r.player_id, r.player_name)}</span>
            <strong>${money(r.owed)}</strong>
          </div>
          <div class="tocw-muted">${escapeHtml(agoText(r.created_at))} · via ${escapeHtml(r.source === "site" ? "Overseer" : "Discord")}${r.must_be_online ? " · only while online" : ""}</div>
          ${r.note ? `<div class="tocw-bank-note">“${escapeHtml(r.note)}”</div>` : ""}
          ${short ? `<div style="color:#ffc6cc;">Vault balance ${money(r.balance_at_request)} when asked — short</div>` : hold ? `<div style="color:#ffdca1;">Offline now — hold off; you'll be pinged when they come online</div>` : ""}
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">${action}</div>
        </div>`;
      }).join("");
    return `<div class="tocw-card">
      <div class="tocw-card-title">Requests to fill</div>
      <div style="display:flex;flex-direction:column;gap:6px;">${list}</div>
      <div class="tocw-muted" style="margin-top:6px;">${q.banker
        ? "Claiming updates the banker card on Discord. Can't pay after all? Unclaim puts it back for another banker. Overseer closes the request when Torn shows the payment."
        : q.linked
          ? "View only — claiming needs the faction's banker role on Discord."
          : "View only — link your Discord (/verify) so Overseer can see a banker role."}</div>
    </div>`;
  }

  async function loadBank(force) {
    const B = state.bank;
    if (!hasBank() || B.loading) return;
    if (!force && B.status && Date.now() - B.loadedAt < 30000) return;
    B.loading = true;
    B.error = null;
    render();
    try {
      const [status, queue] = await Promise.all([
        callFunction("member-bank", { action: "status" }),
        callFunction("member-bank", { action: "queue" }).catch(() => null),
      ]);
      B.status = status;
      B.queue = queue;
      B.loadedAt = Date.now();
      noteBankStatus(B);
    } catch (error) {
      B.error = error?.message || "Banking is unavailable right now.";
    } finally {
      B.loading = false;
      render();
    }
  }

  async function bankAct(body, after) {
    const B = state.bank;
    if (B.busy) return;
    B.busy = true;
    B.error = null;
    B.notice = null;
    render();
    try {
      const res = await callFunction("member-bank", body);
      after(res);
    } catch (error) {
      B.error = error?.message || "That didn't go through.";
    } finally {
      B.busy = false;
      render();
    }
  }

  function bankRequest() {
    const amount = String(state.bank.amount || "").trim();
    if (!amount) {
      state.bank.error = "Enter an amount — 25m, 750k, 25,000,000 or all.";
      render();
      return;
    }
    // v0.33.0: the optional note, only when there is one (an older server ignores it anyway).
    const note = String(state.bank.note || "").trim().slice(0, BANK_NOTE_MAX);
    const body = { action: "request", amount, online: state.bank.online };
    if (note) body.note = note;
    return bankAct(body, (res) => {
      if (res?.status) state.bank.status = res.status;
      if (res?.ok) {
        state.bank.amount = "";
        state.bank.note = "";
      }
      if (res?.message) state.bank[res.ok ? "notice" : "error"] = res.message;
    });
  }

  function bankCancel() {
    const id = state.bank.status?.open?.id;
    if (!id) return;
    return bankAct({ action: "cancel", id }, (res) => {
      if (res?.status) state.bank.status = res.status;
      if (res?.message) state.bank[res.ok ? "notice" : "error"] = res.message;
    });
  }

  function bankClaim(id) {
    if (!id) return;
    return bankAct({ action: "claim", id }, (res) => {
      if (res?.queue) state.bank.queue = res.queue;
      const row = res?.queue?.requests?.find((r) => r.id === id);
      state.bank.notice = row?.claimed_by_me
        ? `Claimed. Discord's banker card is updated. Use "Give ${money(row.owed)} on Torn" — member and amount are filled in, you press Give.`
        : (res?.message || "Couldn't claim that one.");
    });
  }

  // v0.30.3: hand a claimed request back. Same backend path as Discord's Unclaim
  // button (member-bank → bankButton), so the banker card is edited back to
  // "Waiting for a banker" and only the banker who claimed it may do it.
  function bankUnclaim(id) {
    if (!id) return;
    return bankAct({ action: "unclaim", id }, (res) => {
      if (res?.queue) state.bank.queue = res.queue;
      const row = res?.queue?.requests?.find((r) => r.id === id);
      const released = row ? row.status === "open" : false;
      state.bank[released ? "notice" : "error"] = released
        ? "Unclaimed — it's back in the queue and Discord's banker card says so."
        : (res?.message || "Couldn't unclaim that one.");
    });
  }

  // ---- v0.30.2: bank alerts on the TO launcher ---------------------------------------
  // The hidden panel never renders, so the launcher is the only thing on screen. It gets:
  //   - an amber COUNT of open (unclaimed) requests — the same number as the Bank tab;
  //   - a PULSE while any of those is one you haven't looked at on the Bank tab yet;
  //   - a green TICK when your own request was paid since you last looked.
  // Looking = the Bank tab actually on screen (panel open, not minimised).

  function bankOpenRequests(bank) {
    const rows = bank?.queue?.requests;
    return Array.isArray(rows) ? rows.filter((r) => r && r.status === "open") : [];
  }

  function bankAlert(bank) {
    const open = bankOpenRequests(bank);
    const seen = new Set(Array.isArray(bank?.seen) ? bank.seen.map(Number) : []);
    const fresh = open.filter((r) => !seen.has(Number(r.id))).length;
    const paidAt = Date.parse(bank?.status?.lastPaid?.at ?? "");
    const seenAt = Date.parse(bank?.paidSeenAt ?? "");
    // No baseline yet means we have never read a status: don't tick for an old payment.
    const paid = Number.isFinite(paidAt) && Number.isFinite(seenAt) && paidAt > seenAt;
    return { count: open.length, fresh, paid };
  }

  // First status ever read sets the "paid" baseline, so installing the script (or this
  // version) doesn't greet you with a tick for a payment from last week.
  function noteBankStatus(bank) {
    if (bank.paidSeenAt || !bank.status) return;
    bank.paidSeenAt = bank.status.lastPaid?.at || "1970-01-01T00:00:00Z";
    gmSet(STORE.bankPaidSeen, bank.paidSeenAt);
  }

  // The Bank tab is on screen: everything it shows counts as seen.
  function markBankSeen(bank) {
    let changed = false;
    const openIds = bankOpenRequests(bank).map((r) => Number(r.id)).filter(Number.isFinite);
    const seen = new Set(Array.isArray(bank.seen) ? bank.seen : []);
    if (openIds.some((id) => !seen.has(id))) {
      // Keep only ids still open: the list stays small and a closed id can't linger.
      bank.seen = openIds;
      gmSet(STORE.bankSeen, bank.seen);
      changed = true;
    }
    const paidAt = bank.status?.lastPaid?.at;
    if (paidAt && Date.parse(paidAt) > (Date.parse(bank.paidSeenAt ?? "") || 0)) {
      bank.paidSeenAt = paidAt;
      gmSet(STORE.bankPaidSeen, paidAt);
      changed = true;
    }
    return changed;
  }

  function updateLauncher() {
    const launcher = document.getElementById("tocw-launcher");
    if (!launcher) return;
    const alert = hasBank() ? bankAlert(state.bank) : { count: 0, fresh: 0, paid: false };
    let badge = launcher.querySelector(".tocw-l-badge");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "tocw-l-badge";
      badge.setAttribute("aria-hidden", "true");
      launcher.appendChild(badge);
    }
    const war = warAlert();
    const showCount = alert.count > 0;
    const showWar = !showCount && war != null;
    const showPaid = !showCount && !showWar && alert.paid;
    badge.textContent = showCount ? (alert.count > 9 ? "9+" : String(alert.count)) : showWar ? "!" : showPaid ? "✓" : "";
    badge.className = `tocw-l-badge${showCount ? " on" : showWar ? " on war" : showPaid ? " on paid" : ""}`;
    launcher.classList.toggle("tocw-l-pulse", alert.fresh > 0 || war != null);
    launcher.classList.toggle("tocw-l-pulse-paid", alert.fresh === 0 && alert.paid);
    launcher.style.borderColor = alert.fresh > 0 ? "#ffb347" : alert.paid ? "#32d47b" : "#ff6870";
    const parts = [];
    if (showCount) parts.push(`${alert.count} bank request${alert.count === 1 ? "" : "s"} waiting`);
    if (alert.paid) parts.push("your bank request was paid");
    if (war) parts.push(war);
    const label = `Open Torn Overseer${parts.length ? ` — ${parts.join(", ")}` : ""}`;
    launcher.title = `${label} (drag to move)`;
    launcher.setAttribute("aria-label", label);
  }

  // Background read for the badge. Unlike loadBank it never shows a spinner or an error
  // (nobody asked for it), and it re-renders as a background render so an open form keeps
  // what's typed in it.
  async function pollBankQuietly() {
    const B = state.bank;
    if (!hasBank() || B.loading || B.busy) return;
    try {
      const [status, queue] = await Promise.all([
        callFunction("member-bank", { action: "status" }),
        callFunction("member-bank", { action: "queue" }).catch(() => null),
      ]);
      B.status = status;
      B.queue = queue;
      B.loadedAt = Date.now();
      noteBankStatus(B);
    } catch {
      return; // the badge just keeps its last reading
    }
    if (!state.hidden) render({ background: true });
    updateLauncher();
  }

  // ── v0.31.0: War Room Assist heartbeat (Overseer WO-47 slice M4) ──────────────
  // Torn's API never shows a fight in progress, so the War Room's Assist column ("Kiern0
  // is fighting them · In combat now") comes from here: while you are on Torn's attack
  // page and the fight is not over, post `war-room` `fighting { targetId }` every 10s,
  // and `fighting { targetId: null }` when you leave. Display-only — it reads the URL and
  // the page text, never presses anything. The server records it only when the target is
  // on the current War Room enemy roster; anything else answers `recorded: false` and the
  // heartbeat stops for that page.
  const FIGHT_HEARTBEAT_MS = 10_000;
  // Torn ends every fight after 5 minutes; past that (plus slack) we stop on our own even
  // if the end-of-fight text was never recognised.
  const FIGHT_MAX_MS = 5 * 60_000 + 30_000;

  /** The defender id when `href` is Torn's attack page (loader.php?sid=attack&user2ID=…), else null. */
  function attackTargetFromUrl(href) {
    try {
      const u = new URL(href);
      if (!/(^|\.)torn\.com$/i.test(u.hostname)) return null;
      if (!/\/loader\.php$/i.test(u.pathname) || u.searchParams.get("sid") !== "attack") return null;
      const id = Number(u.searchParams.get("user2ID"));
      return Number.isInteger(id) && id > 0 ? id : null;
    } catch {
      return null;
    }
  }

  // The end-of-fight result Torn writes in its dialog ("You hospitalized X", "You lost",
  // "You mugged X and stole $…", "X escaped", "Stalemate"…). Matched only inside the
  // fight's dialog element, never the whole page (faction chat would trip it).
  const FIGHT_OVER_RE =
    /\b(you (hospitali[sz]ed|mugged|defeated|attacked|lost|left|arrested|were defeated|took .+ down)|stalemate|escaped|fight (is )?over|timed out)\b/i;

  function fightLooksOver(text) {
    return FIGHT_OVER_RE.test(String(text || ""));
  }

  /** Keep beating? Not once stopped, not once the fight reads as over, not past Torn's 5 minutes. */
  function shouldBeat({ stopped, over, startedMs, nowMs }) {
    return !stopped && !over && nowMs - startedMs < FIGHT_MAX_MS;
  }

  const fight = { targetId: null, startedMs: 0, timer: null, stopped: false, sentAny: false };

  function fightDialogText() {
    const nodes = document.querySelectorAll('[class*="dialog"], [class*="Dialog"]');
    let out = "";
    for (const n of nodes) out += ` ${n.textContent || ""}`;
    return out;
  }

  function stopFightWatch(clearRow) {
    if (fight.timer) clearInterval(fight.timer);
    fight.timer = null;
    const wasRunning = !fight.stopped;
    fight.stopped = true;
    // Only clear a row we may have written; best effort (a closing tab may cut it short —
    // the server forgets a fight 20s after its last heartbeat anyway).
    if (clearRow && wasRunning && fight.sentAny) {
      callFunction("war-room", { action: "fighting", targetId: null }).catch(() => {});
    }
  }

  function startFightWatch() {
    const id = attackTargetFromUrl(location.href);
    if (!id || !settings().sessionToken) return;
    fight.targetId = id;
    fight.startedMs = Date.now();
    fight.stopped = false;
    const beat = async () => {
      const go = shouldBeat({
        stopped: fight.stopped,
        over: fightLooksOver(fightDialogText()),
        startedMs: fight.startedMs,
        nowMs: Date.now(),
      });
      if (!go) {
        stopFightWatch(true);
        return;
      }
      try {
        const res = await callFunction("war-room", { action: "fighting", targetId: id });
        fight.sentAny = true;
        // Not a War Room enemy (or no room open): nothing to show, stop asking.
        if (res && res.recorded === false) stopFightWatch(false);
      } catch {
        // Offline, no session or Torn rate-limits: Assist is a nice-to-have; try next beat.
      }
    };
    void beat();
    fight.timer = setInterval(() => void beat(), FIGHT_HEARTBEAT_MS);
    window.addEventListener("pagehide", () => stopFightWatch(true), { once: true });
  }

  // ══ v0.32.0: War tab — the Overseer War Room inside Chain Watch (WO-55) ══════════════
  // docs/chain-watch-war-tab-plan.md. The same `war-room` function as the site's War Room,
  // with this script's own session. The tab only exists while a War Room is open (a ranked
  // war is announced or live, or a leader set an opponent); between wars there is nothing
  // to see and nothing is polled beyond one light `peek` a minute.
  //
  // The pure helpers below (war*) are hand-ported from the site's
  // web/src/features/faction/war/room/warRoomModel.ts + warRulesModel.ts + claimJumpModel.ts
  // + reserveAlarmModel.ts, under the same names with a `war` prefix. test/war-room-parity
  // runs both on the same fixtures, so a change on the site that isn't mirrored here fails.
  const WAR_POLL_MS = 5000; // War tab on screen: the full state (the site polls every 5s, 2026-11-29)
  const WAR_PEEK_MS = 60000; // otherwise: does a room exist? (no roster, no "in the room")
  const WAR_SCORE_MS = 30000; // the scoreboard, read from Torn with your own key
  const WAR_BARS_MS = 60000; // energy / life shared with Command while the tab is open
  const WAR_POLL_TIMEOUT_MS = 15000;
  const WAR_ATTACK_PAGE_MS = 15000; // the claim banner on Torn's attack page
  // The War Room said no (401/403: not on the faction's roster, no faction, a dead
  // session): stop asking for a while. Before 0.36.1 a refused peek never stamped a
  // time, so the 1s loop re-asked every second — one install made 64,000 refused calls
  // in 15 hours (2026-11-21). Opening the War tab, or a fresh session, asks again.
  const WAR_REFUSED_BACKOFF_MS = 10 * 60000;
  const WAR_RESERVATION_SECONDS = 300;
  const WAR_ALARM_LEAD_S = 30;
  const FF_TTL_MS = 10 * 60000;
  const OVERSEER_WAR_URL = `https://${OVERSEER_HOST}/faction/war?view=room`;

  const WAR_NO_RULES = {
    offlineOnly: false, idleCountsOffline: false, stopAt: null, score: null, scoreAvailable: false,
    reached: false, close: false, toGo: null, stoppedAt: null, setByName: null, setAt: null, canEdit: false,
  };
  const WAR_PLEDGES = [
    { id: "start", label: "At start" },
    { id: "shortly", label: "Shortly after" },
    { id: "later", label: "Later" },
    { id: "away", label: "Hosp / travel" },
  ];

  function warFormatCountdown(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, "0");
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
  }

  function warFormatSpan(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    if (s < 60) return `${s}s`;
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}d ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    return `${m}m`;
  }

  function warFormatPoints(n) {
    return Math.round(n).toLocaleString("en-US");
  }

  function warLocalClock(epochSec) {
    return new Date(epochSec * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function warActivityOf(m) {
    const a = String(m.lastAction || "").toLowerCase();
    return a === "online" || a === "idle" || a === "offline" ? a : "unknown";
  }

  function warStateKindOf(m, nowSec) {
    const s = String(m.state || "").toLowerCase();
    const timed = m.until === 0 || m.until > nowSec;
    if (s === "okay") return "okay";
    if (s === "hospital") return timed ? "hospital" : "okay";
    if (s === "jail") return timed ? "jail" : "okay";
    if (s === "traveling" || s === "abroad") return "travel";
    return "other";
  }

  function warReservationSecondsLeft(r, nowMs) {
    const at = new Date(r.expiresAt).getTime();
    return Number.isFinite(at) ? Math.max(0, Math.floor((at - nowMs) / 1000)) : 0;
  }

  // ── Claim wording (0.37.0) — the site's warRoomModel, docs/rules/war-room.md ─────────
  /** How long a board row keeps its "Time update" tag after the status check took a stay on. */
  const WAR_STATUS_UPDATE_ROW_MS = 60000;

  /** "under a minute", "18m", "1h 5m" — for the Time update line. */
  function warRoughDuration(seconds) {
    const total = Math.max(0, Math.ceil(seconds));
    if (total < 60) return "under a minute";
    const h = Math.floor(total / 3600);
    const m = Math.ceil((total % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
  }

  /**
   * An abroad claim held while someone flies: { lead, untilMs, tail } (untilMs ticks live),
   * or null. "~" = a seen take-off, "by" = the latest possible landing.
   */
  function warHoldView(r, mine, nowMs) {
    const h = r && r.hold;
    if (!h || !(h.landsAt > nowMs / 1000)) return null;
    const where = h.country ?? "their destination";
    const pre = h.exact ? "~" : "by ";
    if (h.kind === "you-landing") {
      return mine
        ? { lead: `held until you land in ${where} · ${pre}`, untilMs: h.landsAt * 1000, tail: "" }
        : { lead: `held while they fly to ${where}`, untilMs: null, tail: "" };
    }
    return { lead: `held · target lands in ${where} ${pre}`, untilMs: h.landsAt * 1000, tail: "" };
  }

  /**
   * What a claim says after "Yours · " / "Reserved by X · ": checking status → hospital /
   * jail · out in → held for a flight → "out · 4:59 left" after a held stay → "4:59 left".
   * `plain` = the ordinary 5-minute timer (the only case that gets "clears when your hit lands").
   */
  function warClaimView(card, nowMs) {
    const r = card.reservation;
    const nowSec = Math.floor(nowMs / 1000);
    const waiting = card.secondsLeft != null && card.secondsLeft > 0;
    if (r.checking === true && !waiting) return { lead: "checking status…", untilMs: null, tail: "", plain: false };
    if (waiting) {
      return { lead: `${card.stateKind === "jail" ? "jail" : "hospital"} · out in `, untilMs: (nowSec + card.secondsLeft) * 1000, tail: "", plain: false };
    }
    const held = warHoldView(r, card.isMine, nowMs);
    if (held) return { ...held, plain: false };
    const at = new Date(r.expiresAt).getTime();
    return { lead: r.heldStay === true ? "out · " : "", untilMs: Number.isFinite(at) ? at : nowMs, tail: " left", plain: true };
  }

  function warViewText(v, nowMs) {
    return v.lead + (v.untilMs != null ? warFormatCountdown((v.untilMs - nowMs) / 1000) : "") + v.tail;
  }

  function warViewHtml(v, nowMs) {
    return escapeHtml(v.lead)
      + (v.untilMs != null ? `<span data-tocw-war-until="${v.untilMs}">${warFormatCountdown((v.untilMs - nowMs) / 1000)}</span>` : "")
      + escapeHtml(v.tail);
  }

  /** The My target badge, as the site's myClaimBadge: { lead, untilMs, tail, tone }. */
  function warMyBadgeView(card, nowMs) {
    const r = card.reservation;
    if (r.checking === true) return { lead: "Reserved · checking status…", untilMs: null, tail: "", tone: "other" };
    const held = warHoldView(r, true, nowMs);
    if (held) return { ...held, lead: `Reserved · ${held.lead}`, tone: "ready" };
    if (card.secondsLeft != null && card.secondsLeft > 0) {
      const nowSec = Math.floor(nowMs / 1000);
      return { lead: `${card.stateKind === "jail" ? "Jail" : "Hospital"} · out in `, untilMs: (nowSec + card.secondsLeft) * 1000, tail: "", tone: "hosp" };
    }
    const left = warReservationSecondsLeft(r, nowMs);
    const at = new Date(r.expiresAt).getTime();
    return { lead: `${r.heldStay === true ? "Out" : "Reserved"} · `, untilMs: Number.isFinite(at) ? at : nowMs, tail: " left", tone: left <= 60 ? "jail" : "ready" };
  }

  /** "Time update" when my claim's 30s status check found the target in hospital / jail after all. */
  function warStatusUpdateNotice(r, nowMs, holdSeconds) {
    const u = r && r.statusUpdate;
    if (!r || !u) return null;
    const left = u.until - nowMs / 1000;
    if (!(left > 0)) return null;
    const name = r.targetName ?? `#${r.targetId}`;
    return {
      key: `${r.targetId}@${u.at}`,
      text: `Time update: ${name} is in ${u.kind} — out in ${warRoughDuration(left)}. Your reservation holds until then, plus ${Number(holdSeconds) === 90 ? "1:30" : "1 min"}.`,
    };
  }

  /** "Time update" when the target of my abroad claim takes off: the claim holds until they land. */
  function warFlightUpdateNotice(r, nowMs) {
    const h = r && r.hold;
    if (!r || !h || h.kind !== "target-flight") return null;
    const left = h.landsAt - nowMs / 1000;
    if (!(left > 0)) return null;
    const name = r.targetName ?? `#${r.targetId}`;
    const where = h.country ?? "somewhere new";
    return {
      key: `${r.targetId}@flight@${where}`,
      text: `Time update: ${name} is flying to ${where} — lands ${h.exact ? "in about" : "within"} ${warRoughDuration(left)}. Your reservation holds until then, plus 5 min.`,
    };
  }

  function warRulesOf(st) {
    return (st && st.rules) || WAR_NO_RULES;
  }

  function warActivityAllowed(rules, activity) {
    if (!rules.offlineOnly) return true;
    if (activity === "offline") return true;
    return activity === "idle" && rules.idleCountsOffline;
  }

  function warRuleLocks(rules, input) {
    const offLimits = !warActivityAllowed(rules, input.activity);
    if (rules.reached) {
      const text = `Command's stop at ${warFormatPoints(rules.stopAt ?? 0)} was reached`;
      return { offLimits, attack: text, reserve: text };
    }
    const closeText = "Close to the stop — no new fights";
    if (offLimits) {
      const attack = input.isMine ? "Came online — hold until they go offline" : "Command: offline targets only";
      return { offLimits, attack, reserve: rules.close ? closeText : "Command: offline targets only" };
    }
    if (rules.close) return { offLimits, attack: input.isMine ? null : closeText, reserve: closeText };
    return { offLimits, attack: null, reserve: null };
  }

  function warHiddenByRules(rules, input) {
    return rules.offlineOnly && input.offLimits && !input.isMine && !input.hasRetal;
  }

  function warRetalLock(rules) {
    return rules.reached ? `Command's stop at ${warFormatPoints(rules.stopAt ?? 0)} was reached` : null;
  }

  function warAttackCheck(input) {
    const { reservation } = input;
    if (input.isMine) return { mode: "open" };
    if (reservation) {
      const left = warFormatCountdown(warReservationSecondsLeft(reservation, input.nowMs));
      return { mode: "locked", reason: `Reserved by ${reservation.attackerName ?? "someone"} · ${left} left` };
    }
    if (input.priority === "avoid") {
      return input.isCommand ? { mode: "open" } : { mode: "locked", reason: "Command marked this Avoid" };
    }
    return input.reserveOnAttack ? { mode: "reserve-then-open" } : { mode: "open" };
  }

  function warFfLabel(stat) {
    if (!stat) return null;
    const parts = [];
    if (stat.battleEstimateHuman) parts.push(stat.battleEstimateHuman);
    if (stat.fairFight != null) parts.push(`FF ${stat.fairFight.toFixed(2)}`);
    return parts.length ? parts.join(" · ") : null;
  }

  function warStateLabelOf(m, kind, left) {
    if (kind === "okay") return "Okay";
    if (kind === "hospital") return `Hosp ${warFormatCountdown(left ?? 0)}`;
    if (kind === "jail") return `Jail ${warFormatCountdown(left ?? 0)}`;
    if (kind === "travel") return m.description || m.state;
    return m.state;
  }

  /** ff: a Map or plain object of player id → { fairFight, battleEstimate, battleEstimateHuman }. */
  function warFfGet(ff, id) {
    if (!ff) return undefined;
    return typeof ff.get === "function" ? ff.get(id) : ff[id];
  }

  /**
   * Reserve at the leader's limit SWITCHES (same rule as the site, which the server
   * enforces): it releases my OLDEST claim that Command did not assign. If every claim
   * I hold is an order, Reserve is refused with "release it first".
   */
  function warSwitchCheck(myClaims) {
    const nameOf = (r) => r.targetName ?? `#${r.targetId}`;
    const age = (r) => r.createdAt ?? r.expiresAt ?? "";
    const byAge = [...myClaims].sort((a, b) => String(age(a)).localeCompare(String(age(b))) || a.targetId - b.targetId);
    const movable = byAge.find((r) => !r.assigned);
    if (movable) return { ok: true, releases: nameOf(movable) };
    return { ok: false, reason: `Command assigned you ${nameOf(byAge[0])} — release it first` };
  }

  function warBuildCards(st, ff, nowMs) {
    const nowSec = Math.floor(nowMs / 1000);
    const resByTarget = new Map(st.reservations.map((r) => [r.targetId, r]));
    const orderByTarget = new Map(st.orders.map((o) => [o.targetId, o]));
    const myClaims = st.reservations.filter((r) => r.attackerId === st.me.playerId);
    const held = myClaims.length;
    const limit = st.limits.reservationsPerMember;
    const atLimit = held > 0 && held >= limit ? warSwitchCheck(myClaims) : null;
    const rules = warRulesOf(st);
    return st.enemy.members.map((m) => {
      const kind = warStateKindOf(m, nowSec);
      const timed = (kind === "hospital" || kind === "jail") && m.until > 0;
      const left = timed ? Math.max(0, m.until - nowSec) : null;
      const reservation = resByTarget.get(m.id) ?? null;
      const isMine = reservation != null && reservation.attackerId === st.me.playerId;
      const order = orderByTarget.get(m.id);
      const priority = order?.priority ?? null;
      const stat = warFfGet(ff, m.id);
      const activity = warActivityOf(m);
      const locks = warRuleLocks(rules, { activity, isMine });
      let reserve = { ok: true };
      if (isMine) reserve = { ok: true };
      else if (reservation) reserve = { ok: false, reason: `Reserved by ${reservation.attackerName ?? "someone"}` };
      else if (locks.reserve) reserve = { ok: false, reason: locks.reserve };
      else if (priority === "avoid") reserve = { ok: false, reason: "Command marked this target Avoid" };
      else if (atLimit) reserve = atLimit;
      return {
        id: m.id,
        name: m.name,
        level: m.level,
        activity,
        stateKind: kind,
        stateLabel: warStateLabelOf(m, kind, left),
        secondsLeft: left,
        priority,
        note: order?.note ?? "",
        reservation,
        isMine,
        ffText: warFfLabel(stat),
        ffEstimate: stat?.battleEstimate ?? null,
        reserve,
        attack: locks.attack
          ? { mode: "locked", reason: locks.attack }
          : warAttackCheck({
            isMine,
            reservation,
            priority,
            isCommand: st.isCommand,
            reserveOnAttack: st.settings.reserveOnAttack,
            nowMs,
          }),
        canUnreserve: st.canRelease && reservation != null && !isMine,
        flying: m.flight != null,
        landsAt: m.flight?.landsAt ?? null,
        offLimits: locks.offLimits,
      };
    });
  }

  const WAR_ACTIVITY_RANK = { online: 0, idle: 1, offline: 2, unknown: 3 };
  const WAR_STATE_RANK = { okay: 0, hospital: 1, jail: 2, travel: 3, other: 4 };

  /** The site's default "Soonest attackable" order: mine first, Avoid last. */
  function warSortCards(cards) {
    const head = (c) => (c.isMine ? 0 : c.priority === "avoid" ? 2 : 1);
    const byName = (a, b) => a.name.localeCompare(b.name);
    const body = (a, b) =>
      WAR_STATE_RANK[a.stateKind] - WAR_STATE_RANK[b.stateKind] ||
      (a.stateKind === "okay"
        ? (a.priority === "priority" ? 0 : 1) - (b.priority === "priority" ? 0 : 1) ||
          WAR_ACTIVITY_RANK[a.activity] - WAR_ACTIVITY_RANK[b.activity]
        : (a.secondsLeft ?? 0) - (b.secondsLeft ?? 0)) ||
      byName(a, b);
    return [...cards].sort((a, b) => head(a) - head(b) || body(a, b));
  }

  function warPlaneLabel(planeImageType) {
    const labels = { airliner: "Airliner", light_aircraft: "Light aircraft", private_jet: "Private jet" };
    return planeImageType ? labels[String(planeImageType).toLowerCase()] ?? null : null;
  }

  function warStatToneOf(fairFight) {
    if (fairFight == null || !Number.isFinite(fairFight)) return null;
    return fairFight < 2 ? "easy" : fairFight < 3 ? "fair" : "tough";
  }

  function warFlightLines(m, nowSec) {
    const f = m.flight;
    if (!f) return null;
    const where = f.country ?? "abroad";
    const route = f.direction === "out" ? `Torn → ${where}` : `${where} → Torn`;
    let lands;
    if (f.landsAt == null) lands = "Landing time unknown";
    else {
      const left = f.landsAt - nowSec;
      const when = left <= 0 ? "any moment" : f.exact ? `in ${warFormatSpan(left)}` : `≤ ${warFormatSpan(left)}`;
      lands = `Lands ${f.exact ? "~" : "by "}${warLocalClock(f.landsAt)} · ${when}`;
    }
    const plane = warPlaneLabel(m.planeImageType);
    const seen = f.exact && m.departedAt != null ? `seen taking off ${warLocalClock(m.departedAt)}` : "already in the air when we looked";
    const detail = plane ? `${plane} · ${seen}` : seen.charAt(0).toUpperCase() + seen.slice(1);
    return { route, lands, detail };
  }

  const WAR_ACTIVITY_WORD = { online: "Online", idle: "Idle", offline: "Offline" };

  function warStateLine(m, kind, left, nowSec) {
    const idleFor = m.idleSince != null ? warFormatSpan(nowSec - m.idleSince) : null;
    if (kind === "okay") {
      if (idleFor) return `Idle for ${idleFor}`;
      const activity = warActivityOf(m);
      return activity === "unknown" ? "" : WAR_ACTIVITY_WORD[activity];
    }
    let base;
    if (kind === "hospital") base = `Hosp ${warFormatCountdown(left ?? 0)}`;
    else if (kind === "jail") base = `Jail ${warFormatCountdown(left ?? 0)}`;
    else if (kind === "travel") base = m.flight ? "Flying" : `${m.description || "Abroad"} · landed, only hittable there`;
    else base = m.state;
    return idleFor ? `${base} · idle for ${idleFor}` : base;
  }

  function warDotToneOf(kind, activity) {
    if (kind !== "okay") return kind;
    if (activity === "online") return "online";
    return activity === "idle" ? "idle" : "offline";
  }

  /** Every enemy as a board row (the site's List view rows, same rules). */
  function warListRows(st, ff, nowMs) {
    const nowSec = Math.floor(nowMs / 1000);
    const byId = new Map(st.enemy.members.map((m) => [m.id, m]));
    const retalBy = new Map(st.retals.map((r) => [r.enemyId, r]));
    const fightsBy = new Map();
    for (const f of st.fights) {
      if (f.playerId === st.me.playerId) continue;
      fightsBy.set(f.targetId, [...(fightsBy.get(f.targetId) ?? []), f]);
    }
    const autoResolve = st.attacks.error == null;
    const rules = warRulesOf(st);
    const retalLocked = warRetalLock(rules);
    return warBuildCards(st, ff, nowMs).map((card) => {
      const m = byId.get(card.id);
      const stat = warFfGet(ff, card.id);
      const r = retalBy.get(card.id);
      const retalLeft = r ? WAR_RESERVATION_SECONDS - (nowSec - r.endedAt) : 0;
      const fights = fightsBy.get(card.id) ?? [];
      let assist = null;
      if (fights.length > 0) {
        const first = fights[0];
        const who = first.playerName ?? `#${first.playerId}`;
        const startMs = new Date(first.since).getTime();
        assist = {
          text: fights.length === 1 ? `${who} is fighting them` : `${who} and ${fights.length - 1} more are fighting them`,
          since: `In combat now · ${warFormatCountdown(Number.isFinite(startMs) ? (nowMs - startMs) / 1000 : 0)}`,
          locked: retalLocked,
        };
      }
      let claim = { kind: "free" };
      if (card.reservation) {
        const view = warClaimView(card, nowMs);
        const update = card.reservation.statusUpdate;
        const updateAt = update ? new Date(update.at).getTime() : Number.NaN;
        const fresh = update && Number.isFinite(updateAt) && nowMs - updateAt < WAR_STATUS_UPDATE_ROW_MS;
        const clears = view.plain && autoResolve ? " · clears when your hit lands" : "";
        claim = card.isMine
          ? {
            kind: "mine",
            view,
            text: `Yours · ${warViewText(view, nowMs)}${clears}`,
            clears,
            ...(fresh ? { update: `Time update · in ${update.kind}` } : {}),
          }
          : { kind: "other", view, text: `Reserved by ${card.reservation.attackerName ?? "someone"} · ${warViewText(view, nowMs)}` };
      }
      const hasRetal = r != null && retalLeft > 0;
      return {
        ...card,
        hidden: warHiddenByRules(rules, { offLimits: card.offLimits, isMine: card.isMine, hasRetal }),
        dot: warDotToneOf(card.stateKind, card.activity),
        stateLine: warStateLine(m, card.stateKind, card.secondsLeft, nowSec),
        flight: warFlightLines(m, nowSec),
        statEstimate: stat?.battleEstimateHuman ?? null,
        statFF: stat?.fairFight != null ? `FF ${stat.fairFight.toFixed(2)}` : null,
        statTone: warStatToneOf(stat?.fairFight),
        retal: r && hasRetal
          ? {
            text: `Hit ${r.victimName ?? `#${r.victimId}`} · ${warFormatSpan(nowSec - r.endedAt)} ago · ${String(r.result).toLowerCase()}`,
            secondsLeft: retalLeft,
            locked: retalLocked,
          }
          : null,
        assist,
        claim,
      };
    });
  }

  function warAttacksNotice(attacks) {
    if (attacks.error === "needs_key") {
      return "No faction capture key, so Retal is empty and claims don't clear when a hit lands — they still expire.";
    }
    if (attacks.error === "fetch_failed") return "Torn's attack log did not answer just now — Retal may be a little behind.";
    return null;
  }

  function warRosterNotice(enemy) {
    if (enemy.error === "needs_key") {
      return { tone: "error", text: "No Torn key is available to read the enemy roster. Ask leadership to add a capture key." };
    }
    if (enemy.error === "fetch_failed" || enemy.stale) {
      return enemy.members.length > 0
        ? { tone: "warn", text: "Torn did not answer just now — this is the last roster we read. Retrying." }
        : { tone: "error", text: "Could not read the enemy roster from Torn yet. Retrying." };
    }
    return null;
  }

  function warReleasedNotice(releasedBy) {
    if (!releasedBy) return null;
    const target = releasedBy.targetName ?? `#${releasedBy.targetId}`;
    return {
      key: `${releasedBy.targetId}@${releasedBy.at}`,
      text: `${releasedBy.byName ?? "Someone"} released your reservation on ${target}.`,
    };
  }

  function warJumpNoticeText(n, attacksKnown) {
    const target = n.targetName ?? `#${n.targetId}`;
    if (n.byName == null) {
      return {
        tone: "muted",
        text: attacksKnown
          ? `${target} went back into hospital — not by one of us. Your claim ended.`
          : `${target} went back into hospital. Your claim ended.`,
      };
    }
    if (n.retal) {
      return { tone: "info", text: `${n.byName} retaled on ${target} while you had it reserved — fair game under the retal rule. Your claim ended.` };
    }
    return { tone: "warn", text: `${n.byName} hit ${target} while you had it reserved — your claim ended. Pick a new target.` };
  }

  function warJumpTitle(n) {
    if (!n || n.byName == null || n.retal) return null;
    return `⚠ ${n.targetName ?? `#${n.targetId}`} taken by ${n.byName}`;
  }

  function warJumperNoticeText(n) {
    const target = n.targetName ?? `#${n.targetId}`;
    const holder = n.holderName ?? "someone";
    const left = n.secondsLeft > 0 ? ` (${warFormatCountdown(n.secondsLeft)} left)` : "";
    return n.assigned
      ? `${target} was assigned to ${holder}${left} when you hit it. Check the board first.`
      : `${target} was reserved by ${holder}${left} when you hit it. Check the board first.`;
  }

  /** Held targets in hospital / jail with a known release still ahead, soonest first. */
  function warAlarmPlans(reservations, enemy, myId, nowSec) {
    const byId = new Map(enemy.map((m) => [m.id, m]));
    const out = [];
    for (const r of reservations) {
      if (r.attackerId !== myId) continue;
      const m = byId.get(r.targetId);
      if (!m || m.until <= nowSec) continue;
      const kind = warStateKindOf(m, nowSec);
      if (kind !== "hospital" && kind !== "jail") continue;
      out.push({ key: `${m.id}:${m.until}`, targetId: m.id, name: m.name, outAt: m.until, alarmAt: m.until - WAR_ALARM_LEAD_S });
    }
    return out.sort((a, b) => a.outAt - b.outAt || a.targetId - b.targetId);
  }

  function warDueNow(plans, nowSec) {
    return plans.filter((p) => nowSec >= p.alarmAt && nowSec < p.outAt);
  }

  function warRulesStrip(rules) {
    const stopOn = rules.stopAt != null;
    if (!rules.offlineOnly && !stopOn) return null;
    const chips = [];
    if (rules.offlineOnly) chips.push(rules.idleCountsOffline ? "Offline targets only · idle counts as offline" : "Offline targets only");
    if (stopOn) chips.push(`Stop at ${warFormatPoints(rules.stopAt)}`);
    const progress = stopOn && rules.score != null
      ? Math.max(0, Math.min(100, Math.round((rules.score / rules.stopAt) * 100)))
      : rules.reached ? 100 : null;
    if (rules.reached) {
      return {
        tone: "stop",
        chips,
        headline: `STOP — we reached ${warFormatPoints(rules.stopAt)} points`,
        detail: "Command's war rule. Don't attack anyone, here or on Torn — retals included. Every reservation has ended.",
        progress,
      };
    }
    if (rules.close) {
      return {
        tone: "warn",
        chips,
        headline: `Close to the stop — ${warFormatPoints(rules.toGo ?? 0)} points to go`,
        detail: "Finish fights you're in. Don't start new ones. New reservations are closed.",
        progress,
      };
    }
    let detail = null;
    if (stopOn) {
      detail = !rules.scoreAvailable
        ? "This room has no ranked score, so the stop can't apply."
        : rules.score == null
          ? "Waiting for the war score."
          : `${warFormatPoints(rules.score)} now · ${warFormatPoints(rules.toGo ?? 0)} to go`;
    }
    return { tone: "info", chips, headline: null, detail, progress };
  }

  function warHiddenLine(rules, hidden) {
    if (!rules.offlineOnly || hidden <= 0) return null;
    const who = rules.idleCountsOffline ? "online" : "online / idle";
    return `${hidden} ${who} target${hidden === 1 ? "" : "s"} hidden — Command: offline targets only.`;
  }

  function warBar(value) {
    if (!value || typeof value !== "object") return null;
    const { current, maximum } = value;
    return typeof current === "number" && typeof maximum === "number" && Number.isInteger(current) &&
        Number.isInteger(maximum) && current >= 0 && maximum >= 0
      ? { current, maximum }
      : null;
  }

  /** Energy + life out of a `/user?selections=bars` reply (top-level or under `bars`). */
  function warParseUserBars(raw) {
    if (!raw || typeof raw !== "object") return null;
    const nested = raw.bars && typeof raw.bars === "object" ? raw.bars : {};
    const energy = warBar(raw.energy) ?? warBar(nested.energy);
    const life = warBar(raw.life) ?? warBar(nested.life);
    if (!energy || !life || life.current > life.maximum) return null;
    return { energy: energy.current, energyMax: energy.maximum, life: life.current, lifeMax: life.maximum };
  }

  /**
   * The ranked war out of Torn's `/v2/faction/wars`, seen from our side: we are whichever
   * faction is NOT the room's opponent. null when there is no ranked war (a manual room).
   */
  function warScoreFromWars(raw, opponentId) {
    const ranked = raw?.wars?.ranked ?? raw?.ranked ?? null;
    if (!ranked || typeof ranked !== "object") return null;
    const start = Number(ranked.start);
    if (!Number.isFinite(start) || start <= 0) return null;
    const list = Array.isArray(ranked.factions)
      ? ranked.factions
      : Object.entries(ranked.factions || {}).map(([id, f]) => ({ id: Number(id), ...(f || {}) }));
    const sides = list
      .map((f) => ({ id: Number(f?.id) || 0, name: typeof f?.name === "string" ? f.name : "Faction", score: Number(f?.score) || 0 }))
      .filter((s) => s.id > 0);
    if (sides.length < 2) return null;
    const them = sides.find((s) => s.id === Number(opponentId)) ?? null;
    if (!them) return null;
    const us = sides.find((s) => s !== them);
    const end = Number(ranked.end);
    const target = Number(ranked.target);
    return {
      start,
      end: Number.isFinite(end) && end > 0 ? end : null,
      target: Number.isFinite(target) && target > 0 ? target : null,
      us,
      them,
    };
  }

  /** FF Scouter `get-stats` reply → { [id]: stat }. Unknown shapes give an empty object. */
  function parseFfStats(data) {
    const out = {};
    const rows = Array.isArray(data)
      ? data
      : Array.isArray(data?.players) ? data.players : Array.isArray(data?.results) ? data.results : Array.isArray(data?.data) ? data.data : [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const id = Number(row.player_id ?? row.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      const ff = Number(row.fair_fight);
      const est = Number(row.bs_estimate);
      out[id] = {
        fairFight: row.fair_fight == null || !Number.isFinite(ff) ? null : ff,
        battleEstimate: row.bs_estimate == null || !Number.isFinite(est) ? null : est,
        battleEstimateHuman: typeof row.bs_estimate_human === "string" ? row.bs_estimate_human : null,
      };
    }
    return out;
  }

  /** The attack-page banner for one target: mine / held by someone else / free / nothing. */
  function warBannerFor(st, targetId, nowMs) {
    if (!st?.room || !targetId) return null;
    const r = (st.reservations || []).find((x) => x.targetId === targetId);
    const rules = warRulesOf(st);
    if (rules.reached) {
      return { kind: "stop", text: `STOP — Command's stop at ${warFormatPoints(rules.stopAt ?? 0)} was reached. Don't attack.` };
    }
    if (r && r.attackerId === st.me.playerId) {
      return { kind: "mine", text: `Your claim on ${r.targetName ?? `#${targetId}`}`, secondsLeft: warReservationSecondsLeft(r, nowMs) };
    }
    if (r) {
      return {
        kind: "held",
        text: `Held by ${r.attackerName ?? "someone"} — don't hit.`,
        detail: `Their claim ends in ${warFormatCountdown(warReservationSecondsLeft(r, nowMs))}. Hitting it counts as a claim jump.`,
      };
    }
    const order = (st.orders || []).find((o) => o.targetId === targetId);
    const myClaims = (st.reservations || []).filter((x) => x.attackerId === st.me.playerId);
    const held = myClaims.length;
    const limit = st.limits?.reservationsPerMember ?? 1;
    const atLimit = held > 0 && held >= limit ? warSwitchCheck(myClaims) : null;
    const reason = rules.close
      ? "Close to the stop — no new claims"
      : order?.priority === "avoid"
        ? "Command marked this target Avoid"
        : atLimit && !atLimit.ok ? atLimit.reason : null;
    const releases = !reason && atLimit && atLimit.ok ? atLimit.releases : null;
    return { kind: "free", text: "Free · nobody holds this target", held, limit, reason, releases };
  }

  // ── War tab state + IO ─────────────────────────────────────────────────────────────
  function freshWarState() {
    return {
      st: null, loading: false, inFlight: false, error: null, notice: null, busy: false, loadedAt: 0, peekAt: 0,
      // When the last poll of any kind finished (ok or not), and until when to stop
      // asking after a refusal — so a failing poll waits its turn like a good one.
      triedAt: 0, blockedUntil: 0,
      score: null, scoreAt: 0, scoreError: null,
      view: readString(STORE.warView, "all") === "priority" ? "priority" : "all",
      dismissedReleased: null, dismissedJump: null, dismissedJumper: null, dismissedStatus: null, dismissedFlight: null,
      attackNotice: null,
      ff: {}, ffAt: 0, ffIds: "", ffError: null, ffLoading: false,
      firedAlarms: new Set(), stopChirped: false, jumpChirped: null,
      seenRoom: readString(STORE.warSeenRoom, ""),
      barsAt: 0, bars: null, lastReturn: 0,
      banner: null, bannerAt: 0,
    };
  }

  function warRoomOpen() {
    return Boolean(state.war.st?.room) && hasBank();
  }

  function warRoomKey() {
    return state.war.st?.room?.warKey || "";
  }

  // "NEW" on the tab until you open it once for this war.
  function warIsNew() {
    return warRoomOpen() && state.war.seenRoom !== warRoomKey();
  }

  function warTabOnScreen() {
    if (dockActive()) return state.dock.open && activeTab() === "war";
    return !state.hidden && !state.collapsed && !state.settingsOpen && !state.focus && activeTab() === "war";
  }

  // v0.35.3: Torn PDA's GM storage does not survive a page load, so a typed FF Scouter
  // key vanished after every fight (Xnappum, 2026-11-14). An FF Scouter key IS a Torn key
  // registered once at ffscouter.com, so with no saved key PDA's own injected key is used
  // instead — nothing new is stored, and nothing is put in page-readable localStorage.
  // v0.36.0: on PDA a typed FF Scouter key is also kept in page storage, tagged with the
  // Torn account (like the session mirror) so another account on the phone never picks it
  // up — but only after Torn confirms it is NOT a Full-access key (owner-approved
  // 2026-11-21). FF Scouter's own script keeps the same key in page storage everywhere.
  const PDA_FF_MIRROR = "tocw_pda_ff";

  function readPdaFfKey() {
    const tornKey = settings().tornKey;
    if (!tornKey) return "";
    try {
      const raw = localStorage.getItem(PDA_FF_MIRROR);
      const m = raw ? JSON.parse(raw) : null;
      return m && typeof m.f === "string" && m.a === keyTag(tornKey) ? m.f.trim() : "";
    } catch {
      return "";
    }
  }

  function rememberPdaFfKey(ffKeyValue) {
    const tornKey = settings().tornKey;
    if (!isTornPda() || !tornKey || !ffKeyValue) return false;
    try {
      localStorage.setItem(PDA_FF_MIRROR, JSON.stringify({ f: ffKeyValue, a: keyTag(tornKey) }));
      return true;
    } catch {
      return false;
    }
  }

  function forgetFfKey() {
    gmSet(STORE.ffKey, "");
    try {
      localStorage.removeItem(PDA_FF_MIRROR);
    } catch {
      /* ignore */
    }
    state.war.ff = {};
    state.war.ffIds = "";
    state.war.ffError = null;
    state.targetFf = { map: {}, sig: "", at: 0, error: null };
  }

  /** Torn `/key/info` reply → true when the key is Full access (level 4 or a "Full" type). */
  function keyInfoIsFull(data) {
    const info = data?.info && typeof data.info === "object" ? data.info : data || {};
    const access = info.access && typeof info.access === "object" ? info.access : {};
    const level = Number(info.access_level ?? access.level);
    const type = String(info.access_type ?? access.type ?? "");
    return (Number.isFinite(level) && level >= 4) || /full/i.test(type);
  }

  // Ask Torn what kind of key this is. Resolves "full" | "ok" | "unknown" (no answer).
  async function checkFfKeyAccess(key) {
    try {
      const url = new URL("https://api.torn.com/v2/key/info");
      url.searchParams.set("key", key);
      url.searchParams.set("comment", COMMENT);
      const data = await requestJson(url.toString());
      if (!data || typeof data !== "object" || data.error) return "unknown";
      return keyInfoIsFull(data) ? "full" : "ok";
    } catch {
      return "unknown";
    }
  }

  function savedFfKey() {
    return readString(STORE.ffKey, "").trim() || readPdaFfKey();
  }

  function ffKey() {
    return savedFfKey() || pdaApiKey();
  }

  function ffUsingPdaKey() {
    return !savedFfKey() && !!pdaApiKey();
  }

  async function warCall(action, body = {}) {
    return callFunction("war-room", { action, ...body });
  }

  // One poll at a time, none waits past WAR_POLL_TIMEOUT_MS (the site's 2026-10-31 rule:
  // on PDA a request can hang for minutes, and stacking new ones on top made it worse).
  async function warPoll({ peek = false, fresh = false } = {}) {
    const W = state.war;
    if (!hasBank() || (W.inFlight && !fresh)) return;
    if (Date.now() < W.blockedUntil) return;
    W.inFlight = true;
    let timer = null;
    try {
      const res = await Promise.race([
        warCall("state", peek ? { peek: true } : fresh ? { fresh: true } : {}),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Lost contact with the War Room — retrying.")), WAR_POLL_TIMEOUT_MS);
        }),
      ]);
      warAdopt(res, peek);
      W.error = null;
    } catch (error) {
      if (!peek) W.error = error?.message || "Lost contact with the War Room — retrying.";
      if (error && (error.status === 401 || error.status === 403)) W.blockedUntil = Date.now() + WAR_REFUSED_BACKOFF_MS;
    } finally {
      if (timer) clearTimeout(timer);
      W.inFlight = false;
      W.triedAt = Date.now();
    }
  }

  // A peek carries no enemy roster: keep the last full one so the board doesn't blank.
  function warAdopt(next, peek) {
    const W = state.war;
    if (!next || typeof next !== "object") return;
    const wasOpen = warRoomOpen();
    if (peek && W.st?.room && next.room && W.st.room.warKey === next.room.warKey) {
      W.st = { ...next, enemy: W.st.enemy, attacks: W.st.attacks, retals: W.st.retals, fights: W.st.fights, team: W.st.team };
      W.peekAt = Date.now();
    } else {
      W.st = next;
      if (peek) W.peekAt = Date.now();
      else W.loadedAt = Date.now();
    }
    if (wasOpen && !warRoomOpen() && state.tab === "war") state.tab = "chain";
    warAfterState();
  }

  async function warAct(action, body = {}) {
    const W = state.war;
    if (W.busy) return false;
    W.busy = true;
    W.error = null;
    W.attackNotice = null;
    render();
    try {
      warAdopt(await warCall(action, body), false);
      return true;
    } catch (error) {
      W.error = error?.message || "That did not go through. Try again.";
      return false;
    } finally {
      W.busy = false;
      render();
    }
  }

  // Reserve on attack: open the tab inside the click (so it isn't blocked), claim, then
  // send it to Torn's attack page. On PDA a new tab isn't a thing — go in place instead.
  function warAttackWithReserve(targetId) {
    const W = state.war;
    const url = `https://www.torn.com/loader.php?sid=attack&user2ID=${targetId}`;
    const inPlace = typeof window.PDA_httpGet === "function";
    const w = inPlace ? null : window.open("about:blank", "_blank");
    if (w) w.opener = null;
    W.busy = true;
    W.attackNotice = null;
    render();
    warCall("reserve", { targetId, viaAttack: true })
      .then((next) => {
        warAdopt(next, false);
        if (inPlace) window.location.href = url;
        else if (w) w.location.href = url;
        else W.attackNotice = { targetId, text: "Popup blocked — press Attack again.", href: url };
      })
      .catch((error) => {
        w?.close();
        W.attackNotice = { targetId, text: error?.message || "Could not claim that target. Try again." };
      })
      .finally(() => {
        W.busy = false;
        render();
      });
  }

  // The scoreboard: Torn's /faction/wars with YOUR key (war-watch refuses keyless sessions).
  async function warLoadScore() {
    const W = state.war;
    const room = W.st?.room;
    if (!room || room.source !== "ranked" || !settings().tornKey) {
      W.score = null;
      return;
    }
    if (Date.now() - W.scoreAt < WAR_SCORE_MS) return;
    W.scoreAt = Date.now();
    try {
      W.score = warScoreFromWars(await tornFetch("/faction/wars"), room.opponentId);
      W.scoreError = null;
    } catch (error) {
      W.scoreError = error?.message || "Couldn't read the score.";
    }
  }

  async function warShareBars() {
    const W = state.war;
    if (!settings().tornKey || Date.now() - W.barsAt < WAR_BARS_MS) return;
    W.barsAt = Date.now();
    try {
      const bars = warParseUserBars(await tornFetch("/user/bars"));
      if (!bars) return;
      W.bars = bars;
      await warCall("bars", bars);
    } catch {
      /* best effort — Command just sees older bars */
    }
  }

  async function warLoadFf() {
    const W = state.war;
    const key = ffKey();
    const ids = (W.st?.enemy?.members || []).map((m) => m.id).filter((id) => id > 0);
    if (!key || ids.length === 0 || W.ffLoading) return;
    const sig = [...ids].sort((a, b) => a - b).join(",");
    if (sig === W.ffIds && Date.now() - W.ffAt < FF_TTL_MS) return;
    W.ffLoading = true;
    try {
      const next = {};
      for (let i = 0; i < ids.length; i += 100) {
        const url = new URL("https://ffscouter.com/api/v1/get-stats");
        url.searchParams.set("key", key);
        url.searchParams.set("targets", ids.slice(i, i + 100).join(","));
        const data = await requestJson(url.toString());
        if (data && typeof data === "object" && !Array.isArray(data) && data.error) {
          throw new Error(typeof data.error === "string" ? data.error : data.error?.message || "FF Scouter returned an error.");
        }
        Object.assign(next, parseFfStats(data));
      }
      W.ff = next;
      W.ffIds = sig;
      W.ffAt = Date.now();
      W.ffError = null;
    } catch (error) {
      W.ffError = error?.message || "FF Scouter didn't answer.";
      if (ffUsingPdaKey()) W.ffError += " (Using your TornPDA key — register it once at ffscouter.com.)";
      W.ffAt = Date.now(); // don't hammer it; try again after the TTL
      W.ffIds = sig;
    } finally {
      W.ffLoading = false;
    }
  }

  // After every state: alarms, notices that make a noise, the tab title.
  function warAfterState() {
    const W = state.war;
    const st = W.st;
    if (!st?.room) return;
    const rules = warRulesOf(st);
    if (rules.reached && !W.stopChirped) {
      W.stopChirped = true;
      if (state.alarm) fireAlarm("drop", `STOP — Command's stop at ${warFormatPoints(rules.stopAt ?? 0)} was reached.`);
    }
    if (!rules.reached) W.stopChirped = false;
    const jumped = st.me?.jumped;
    if (jumped && jumped.id !== W.dismissedJump && jumped.id !== W.jumpChirped && warJumpTitle(jumped)) {
      W.jumpChirped = jumped.id;
      if (state.alarm) fireAlarm("shift", warJumpTitle(jumped));
    }
  }

  // Every second: the 30s-before-release chirp (opt-in = the 🔔 alarms switch), the tab
  // title, and the launcher badge.
  let warTitleBase = null;
  function warTick() {
    const W = state.war;
    const st = W.st;
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    let title = null;
    if (st?.room) {
      const plans = warAlarmPlans(st.reservations || [], st.enemy?.members || [], st.me.playerId, nowSec);
      const due = warDueNow(plans, nowSec);
      for (const p of due) {
        if (W.firedAlarms.has(p.key)) continue;
        W.firedAlarms.add(p.key);
        if (state.alarm) fireAlarm("shift", `${p.name} is out of hospital in ${warFormatCountdown(p.outAt - nowSec)} — get ready.`);
      }
      if (due.length > 0 && nowSec % 2 === 0) title = `⏰ ${due[0].name} out in ${warFormatCountdown(due[0].outAt - nowSec)}`;
      const rules = warRulesOf(st);
      if (rules.reached) title = "⛔ STOP";
      const jumped = st.me?.jumped && st.me.jumped.id !== W.dismissedJump ? st.me.jumped : null;
      if (!title && warJumpTitle(jumped)) title = warJumpTitle(jumped);
    }
    if (title) {
      if (warTitleBase == null) warTitleBase = document.title;
      document.title = `${title} — ${warTitleBase}`;
    } else if (warTitleBase != null) {
      document.title = warTitleBase;
      warTitleBase = null;
    }
    // Live countdowns in the War tab without a rebuild.
    if (warTabOnScreen()) {
      const box = document.getElementById("tocw");
      if (box) {
        for (const el of box.querySelectorAll("[data-tocw-war-until]")) {
          const at = Number(el.getAttribute("data-tocw-war-until"));
          if (Number.isFinite(at)) el.textContent = warFormatCountdown((at - nowMs) / 1000);
        }
      }
    }
  }

  function warLoop() {
    const W = state.war;
    if (!hasBank() || document.visibilityState !== "visible") return;
    const now = Date.now();
    if (warTabOnScreen() && warRoomOpen()) {
      if (now - Math.max(W.loadedAt, W.triedAt) >= WAR_POLL_MS && !W.inFlight) {
        void warPoll().then(async () => {
          await Promise.all([warLoadScore(), warLoadFf()]);
          if (warTabOnScreen()) render({ background: true });
        });
      }
      void warShareBars();
    } else if (now - Math.max(W.peekAt, W.loadedAt, W.triedAt) >= WAR_PEEK_MS && !W.inFlight) {
      void warPoll({ peek: true }).then(() => {
        if (!state.hidden) render({ background: true });
        updateLauncher();
      });
    }
  }

  function startWarWatch() {
    setTimeout(() => void warPoll({ peek: true }).then(() => { render({ background: true }); updateLauncher(); }), 2500);
    setInterval(warLoop, 1000);
    setInterval(warTick, 1000);
    // Coming back from Torn's attack tab: poll at once with `fresh` (reads a newer attack
    // log, so a landed hit clears the claim), and once more a few seconds later.
    const onReturn = () => {
      const W = state.war;
      if (document.visibilityState !== "visible" || !warRoomOpen()) return;
      if (Date.now() - W.lastReturn < 2000) return;
      W.lastReturn = Date.now();
      const go = () => void warPoll({ fresh: true }).then(() => render({ background: true }));
      go();
      setTimeout(go, 4500);
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
  }

  // ── War tab rendering ───────────────────────────────────────────────────────────────
  function warAttackUrl(id) {
    return `https://www.torn.com/loader.php?sid=attack&user2ID=${id}`;
  }

  function warAttackButton(row, busy) {
    if (row.attack.mode === "locked") {
      return `<button class="tocw-wr-btn" disabled title="${escapeHtml(row.attack.reason || "")}">Attack</button>`;
    }
    if (row.attack.mode === "reserve-then-open") {
      return `<button class="tocw-wr-btn" data-tocw-war-attack="${row.id}" ${busy ? "disabled" : ""} title="Claims this target for 5 minutes, then opens the attack page">Attack ↗</button>`;
    }
    // Ghost on the board (Reserve is the red one there), as on the site.
    return `<a class="tocw-wr-btn" href="${warAttackUrl(row.id)}" target="_blank" rel="noreferrer noopener">Attack ↗</a>`;
  }

  function warClaimCell(row, busy, nowMs) {
    if (row.claim.kind === "free") {
      return `<button class="tocw-wr-btn primary" data-tocw-war-reserve="${row.id}" ${busy || !row.reserve.ok ? "disabled" : ""} ${row.reserve.ok ? "" : `title="${escapeHtml(row.reserve.reason)}"`}>Reserve</button>
        ${row.reserve.ok ? "" : `<div class="tocw-wr-fine">${escapeHtml(row.reserve.reason)}</div>`}
        ${row.reserve.ok && row.reserve.releases ? `<div class="tocw-wr-fine warn">Releases ${escapeHtml(row.reserve.releases)}</div>` : ""}`;
    }
    const view = row.claim.view ?? warClaimView(row, nowMs);
    if (row.claim.kind === "mine") {
      return `<button class="tocw-wr-btn" data-tocw-war-release="${row.id}" ${busy ? "disabled" : ""}>Release</button>
        <div class="tocw-wr-fine ok">Yours · ${warViewHtml(view, nowMs)}${escapeHtml(row.claim.clears ?? "")}</div>
        ${row.claim.update ? `<div class="tocw-wr-fine warn">${escapeHtml(row.claim.update)}</div>` : ""}`;
    }
    return `<div class="tocw-wr-fine">Held by <strong>${escapeHtml(row.reservation.attackerName ?? "someone")}</strong> · ${warViewHtml(view, nowMs)}</div>
      ${row.canUnreserve ? `<button class="tocw-wr-btn small" data-tocw-war-unreserve="${row.id}" ${busy ? "disabled" : ""} title="End their claim">Unreserve</button>` : ""}`;
  }

  function warRowHtml(row, busy, nowMs) {
    const W = state.war;
    const notice = W.attackNotice && W.attackNotice.targetId === row.id ? W.attackNotice : null;
    const badges = `${row.priority === "priority" ? `<span class="tocw-wr-badge jail">Priority</span>` : ""}${row.priority === "avoid" ? `<span class="tocw-wr-badge hosp">Avoid</span>` : ""}`;
    const stats = row.statEstimate || row.statFF
      ? `<div class="tocw-wr-full tocw-wr-fine">${row.statEstimate ? `<span class="tocw-wr-mono">~${escapeHtml(row.statEstimate)}</span> ` : ""}${row.statFF ? `<span class="tocw-wr-tone ${row.statTone || ""}">${escapeHtml(row.statFF)}${row.statTone ? ` · ${row.statTone}` : ""}</span>` : ""}</div>`
      : "";
    const help = [
      row.retal
        ? `<div class="tocw-wr-help retal"><div>${escapeHtml(row.retal.text)}</div>${row.retal.locked
          ? `<button class="tocw-wr-btn small retal" disabled title="${escapeHtml(row.retal.locked)}">Retal</button>`
          : `<a class="tocw-wr-btn small retal" href="${warAttackUrl(row.id)}" target="_blank" rel="noreferrer noopener">Retal ↗</a>`} <span class="tocw-wr-mono">${warFormatCountdown(row.retal.secondsLeft)} left</span></div>`
        : "",
      row.assist
        ? `<div class="tocw-wr-help assist"><div>${escapeHtml(row.assist.text)}</div>${row.assist.locked
          ? `<button class="tocw-wr-btn small assist" disabled>Assist</button>`
          : `<a class="tocw-wr-btn small assist" href="${warAttackUrl(row.id)}" target="_blank" rel="noreferrer noopener">Assist ↗</a>`} <span class="tocw-wr-mono">${escapeHtml(row.assist.since)}</span></div>`
        : "",
    ].join("");
    return `<div class="tocw-wr-row${row.isMine ? " mine" : ""}${row.priority === "avoid" ? " avoid" : ""}">
      <div class="tocw-wr-full">
        <div class="tocw-wr-name"><span class="tocw-wr-dot ${row.dot}" aria-hidden="true"></span>${profileLink(row.id, row.name)} <span class="tocw-wr-muted">[${row.id}] · lvl ${row.level}</span>${badges}${targetStarHtml(row.id, row.name, "tocw-wr-star")}</div>
        ${row.stateLine ? `<div class="tocw-wr-state ${row.dot}">${escapeHtml(row.stateLine)}</div>` : ""}
        ${row.flight ? `<div class="tocw-wr-fine">${escapeHtml(row.flight.route)} · ${escapeHtml(row.flight.lands)}</div>` : ""}
        ${row.note ? `<div class="tocw-wr-fine note">Order: ${escapeHtml(row.note)}</div>` : ""}
      </div>
      ${stats}
      ${help ? `<div class="tocw-wr-full">${help}</div>` : ""}
      <div class="tocw-wr-claim">${warClaimCell(row, busy, nowMs)}</div>
      <div class="tocw-wr-attack">${warAttackButton(row, busy)}
        ${row.attack.mode === "locked" && row.claim.kind !== "other" && row.attack.reason ? `<div class="tocw-wr-fine">${escapeHtml(row.attack.reason)}</div>` : ""}
        ${notice ? `<div class="tocw-wr-fine warn">${escapeHtml(notice.text)}${notice.href ? ` <a href="${escapeHtml(notice.href)}" target="_blank" rel="noreferrer noopener">Open ↗</a>` : ""}</div>` : ""}
      </div>
    </div>`;
  }

  function warHeaderHtml(st, nowMs) {
    const W = state.war;
    const room = st.room;
    const opponent = room.opponentName ?? W.score?.them?.name ?? `Faction ${room.opponentId}`;
    const nowSec = Math.floor(nowMs / 1000);
    const sc = W.score;
    let badge = room.source === "ranked" ? "Ranked war" : "Opened by Command";
    let badgeClass = "other";
    let body = "";
    if (sc && sc.start > nowSec) {
      badge = "Announced";
      badgeClass = "jail";
      body = `<div><div class="tocw-wr-label">Starts in</div><div class="tocw-wr-big" data-tocw-war-until="${sc.start * 1000}">${warFormatCountdown(sc.start - nowSec)}</div>
        <div class="tocw-wr-fine">${tctTime(new Date(sc.start * 1000).toISOString(), true)}${sc.target ? ` · target ${warFormatPoints(sc.target)}` : ""}</div></div>`;
    } else if (sc) {
      const lead = sc.us.score - sc.them.score;
      badge = lead >= 0 ? `Leading +${warFormatPoints(lead)}` : `Behind ${warFormatPoints(lead)}`;
      badgeClass = lead >= 0 ? "ready" : "hosp";
      const pct = sc.us.score + sc.them.score > 0 ? Math.round((sc.us.score / (sc.us.score + sc.them.score)) * 100) : 50;
      body = `<div class="tocw-wr-score"><span class="us">${warFormatPoints(sc.us.score)}</span><span class="tocw-wr-muted">–</span><span class="them">${warFormatPoints(sc.them.score)}</span>${sc.target ? `<span class="tocw-wr-fine" style="margin-left:auto;">target ${warFormatPoints(sc.target)}</span>` : ""}</div>
        <div class="tocw-wr-bar" aria-hidden="true"><div style="width:${pct}%;"></div></div>`;
    }
    return `<section class="tocw-wr-card">
      <div class="tocw-wr-head"><h3>vs ${escapeHtml(opponent)}</h3><span class="tocw-wr-badge ${badgeClass}">${escapeHtml(badge)}</span></div>
      ${body}
      <div class="tocw-wr-fine">${st.enemy.members.length ? `${st.enemy.members.length} members · ` : ""}${st.pledges.answered} of ${st.pledges.total} of us have said when they can fight.</div>
    </section>`;
  }

  function warRulesHtml(rules) {
    const strip = warRulesStrip(rules);
    if (!strip) return "";
    return `<div class="tocw-wr-strip ${strip.tone}">
      ${strip.headline ? `<strong>${escapeHtml(strip.headline)}</strong>` : `<span class="tocw-wr-fine">War rules · set by Command</span>`}
      <div class="tocw-wr-chips">${strip.chips.map((c) => `<span class="tocw-wr-badge ${strip.tone === "stop" ? "hosp" : "jail"}">${escapeHtml(c)}</span>`).join("")}</div>
      ${strip.detail ? `<div class="tocw-wr-fine">${escapeHtml(strip.detail)}</div>` : ""}
      ${strip.progress != null ? `<div class="tocw-wr-bar thin" aria-hidden="true"><div style="width:${strip.progress}%;"></div></div>` : ""}
    </div>`;
  }

  function warMyTargetHtml(st, rows, nowMs) {
    const W = state.war;
    const busy = W.busy;
    const rules = warRulesOf(st);
    const mine = rows.find((c) => c.isMine && c.id === st.me.targetId) ?? rows.find((c) => c.isMine) ?? null;
    const myRes = mine ? st.reservations.find((r) => r.targetId === mine.id) : null;
    const released = warReleasedNotice(st.me.releasedBy);
    const releasedText = released && released.key !== W.dismissedReleased ? released : null;
    const jumped = st.me.jumped && st.me.jumped.id !== W.dismissedJump ? st.me.jumped : null;
    const jumpText = jumped ? warJumpNoticeText(jumped, st.attacks.error == null) : null;
    const badge = mine && myRes ? warMyBadgeView({ ...mine, reservation: myRes }, nowMs) : null;
    const statusNote = warStatusUpdateNotice(myRes, nowMs, st.settings?.holdSeconds);
    const statusText = statusNote && statusNote.key !== W.dismissedStatus ? statusNote : null;
    const flightNote = warFlightUpdateNotice(myRes, nowMs);
    const flightText = flightNote && flightNote.key !== W.dismissedFlight ? flightNote : null;
    return `<section class="tocw-wr-card" aria-label="My target">
      <div class="tocw-wr-head"><h3>My target</h3>${badge
        ? `<span class="tocw-wr-badge ${badge.tone}">${warViewHtml(badge, nowMs)}</span>`
        : `<span class="tocw-wr-badge other">Nothing reserved</span>`}</div>
      ${statusText ? `<div class="tocw-wr-alert warn">${escapeHtml(statusText.text)} <button class="tocw-wr-btn small" data-tocw-war-dismiss="status">Dismiss</button></div>` : ""}
      ${flightText ? `<div class="tocw-wr-alert warn">${escapeHtml(flightText.text)} <button class="tocw-wr-btn small" data-tocw-war-dismiss="flight">Dismiss</button></div>` : ""}
      ${jumpText ? `<div class="tocw-wr-alert ${jumpText.tone}">${escapeHtml(jumpText.text)} <button class="tocw-wr-btn small" data-tocw-war-dismiss="jump">Dismiss</button></div>` : ""}
      ${releasedText ? `<div class="tocw-wr-alert warn">${escapeHtml(releasedText.text)} <button class="tocw-wr-btn small" data-tocw-war-dismiss="released">Dismiss</button></div>` : ""}
      ${rules.reached ? `<div class="tocw-wr-alert stop">Command's stop at ${warFormatPoints(rules.stopAt ?? 0)} points was reached — every claim has ended.</div>` : ""}
      ${mine ? `<div>
          <div class="tocw-wr-name big">${profileLink(mine.id, mine.name)} <span class="tocw-wr-muted">[${mine.id}] · lvl ${mine.level}</span></div>
          <div class="tocw-wr-chips">${mine.stateKind !== "okay" ? `<span class="tocw-wr-badge ${mine.stateKind === "hospital" ? "hosp" : mine.stateKind === "travel" ? "away" : "jail"}">${escapeHtml(mine.stateLabel)}</span>` : ""}${mine.ffText ? `<span class="tocw-wr-badge away">${escapeHtml(mine.ffText)}</span>` : ""}</div>
          ${mine.note ? `<div class="tocw-wr-fine note">Order: ${escapeHtml(mine.note)}</div>` : ""}
          ${mine.attack.mode === "locked" && mine.attack.reason ? `<div class="tocw-wr-alert warn">${escapeHtml(mine.attack.reason)}</div>` : ""}
        </div>
        <div class="tocw-wr-pair">${mine.attack.mode === "locked"
          ? `<button class="tocw-wr-btn" disabled>Attack</button>`
          : `<a class="tocw-wr-btn red" href="${warAttackUrl(mine.id)}" target="_blank" rel="noreferrer noopener">Attack ↗</a>`}
          <button class="tocw-wr-btn" data-tocw-war-release="${mine.id}" ${busy ? "disabled" : ""}>Release</button></div>`
        : `<div class="tocw-wr-fine">Reserve a target on the board below — it's yours for 5 minutes.</div>`}
    </section>`;
  }

  function warStatusHtml(st) {
    const W = state.war;
    const busy = W.busy ? "disabled" : "";
    const bars = W.bars;
    return `<section class="tocw-wr-card" aria-label="My status">
      <h3>My status</h3>
      <div class="tocw-wr-seg two" role="group" aria-label="Ready or away">
        ${["ready", "away"].map((s) => `<button data-tocw-war-status="${s}" class="${st.me.status === s ? "on" : ""}" aria-pressed="${st.me.status === s}" ${busy}>${s === "ready" ? "Ready" : "Away"}</button>`).join("")}
      </div>
      <div>
        <div class="tocw-wr-label">When can you fight?</div>
        <div class="tocw-wr-seg two" role="group" aria-label="Availability">
          ${WAR_PLEDGES.map((p) => `<button data-tocw-war-pledge="${p.id}" class="${st.me.pledge === p.id ? "on" : ""}" aria-pressed="${st.me.pledge === p.id}" ${busy}>${p.label}</button>`).join("")}
        </div>
      </div>
      <div class="tocw-wr-fine">${bars ? `Energy ${bars.energy}/${bars.energyMax} · Life ${bars.life.toLocaleString("en-US")}/${bars.lifeMax.toLocaleString("en-US")} — ` : ""}shared with Command while this tab is open.</div>
    </section>`;
  }

  function warBoardHtml(st, rows, nowMs) {
    const W = state.war;
    const rules = warRulesOf(st);
    const visible = rows.filter((r) => !r.hidden);
    const hiddenCount = rows.length - visible.length;
    const priorityCount = visible.filter((r) => r.priority === "priority").length;
    const shown = warSortCards(W.view === "priority" ? visible.filter((r) => r.priority === "priority") : visible);
    const attackable = visible.filter((r) => r.stateKind === "okay").length;
    const hospital = visible.filter((r) => r.stateKind === "hospital").length;
    const flying = visible.filter((r) => r.flying).length;
    const reserved = st.reservations.length;
    const mineCount = rows.filter((r) => r.isMine).length;
    const hidden = warHiddenLine(rules, hiddenCount);
    const attacksNote = warAttacksNotice(st.attacks);
    return `<section class="tocw-wr-card" aria-label="Target board">
      <div class="tocw-wr-head"><h3>Targets</h3><span class="tocw-wr-fine">${st.enemy.fetchedAt ? `data ${Math.max(0, Math.round((nowMs - new Date(st.enemy.fetchedAt).getTime()) / 1000))}s old` : ""}</span></div>
      <div class="tocw-wr-chips">
        <span class="tocw-wr-badge ready">Attackable ${attackable}</span><span class="tocw-wr-badge hosp">Hospital ${hospital}</span><span class="tocw-wr-badge away">Flying ${flying}</span><span class="tocw-wr-badge other">Reserved ${reserved}</span><span class="tocw-wr-badge other">Yours ${mineCount} / ${st.limits.reservationsPerMember}</span>
      </div>
      <div class="tocw-wr-seg two" role="tablist" aria-label="Board view">
        <button data-tocw-war-view="all" class="${W.view === "all" ? "on" : ""}" role="tab" aria-selected="${W.view === "all"}">All ${visible.length}</button>
        <button data-tocw-war-view="priority" class="${W.view === "priority" ? "on" : ""}" role="tab" aria-selected="${W.view === "priority"}">Priority ${priorityCount}</button>
      </div>
      ${attacksNote ? `<div class="tocw-wr-fine">${escapeHtml(attacksNote)}</div>` : ""}
      ${!ffKey() ? `<div class="tocw-wr-fine">Add your FF Scouter key in Settings to see stat estimates on every target.</div>` : W.ffError ? `<div class="tocw-wr-fine warn">FF Scouter: ${escapeHtml(W.ffError)}</div>` : ""}
      <div class="tocw-wr-list">
        ${shown.length ? shown.map((r) => warRowHtml(r, W.busy, nowMs)).join("") : `<div class="tocw-wr-row"><div class="tocw-wr-full tocw-wr-muted">${st.enemy.members.length ? "Nobody matches this view right now." : "Reading the enemy roster…"}</div></div>`}
      </div>
      ${hidden ? `<div class="tocw-wr-fine">${escapeHtml(hidden)}</div>` : ""}
    </section>`;
  }

  function renderWarTab() {
    const W = state.war;
    const st = W.st;
    if (!st?.room) {
      return `<div class="tocw-muted">${W.loading || W.inFlight ? "Opening the War Room…" : "No war room is open."}</div>`;
    }
    const nowMs = Date.now();
    const rows = warListRows(st, W.ff, nowMs);
    const rules = warRulesOf(st);
    const roster = warRosterNotice(st.enemy);
    const jumper = st.me.jumpedSomeone && st.me.jumpedSomeone.id !== W.dismissedJumper ? st.me.jumpedSomeone : null;
    return `<div class="tocw-wr">
      ${W.error ? `<div class="tocw-alert bad">${escapeHtml(W.error)}</div>` : ""}
      ${W.notice ? `<div class="tocw-alert">${escapeHtml(W.notice)}</div>` : ""}
      ${warRulesHtml(rules)}
      ${warHeaderHtml(st, nowMs)}
      ${jumper ? `<div class="tocw-wr-alert info">${escapeHtml(warJumperNoticeText(jumper))} <button class="tocw-wr-btn small" data-tocw-war-dismiss="jumper">Dismiss</button></div>` : ""}
      ${roster ? `<div class="tocw-wr-alert ${roster.tone === "error" ? "stop" : "warn"}">${escapeHtml(roster.text)}</div>` : ""}
      ${warMyTargetHtml(st, rows, nowMs)}
      ${warStatusHtml(st)}
      ${warBoardHtml(st, rows, nowMs)}
      <div class="tocw-wr-fine" style="text-align:center;">Attack opens Torn's own attack page. Overseer never attacks for you.</div>
    </div>`;
  }

  function wireWar(box) {
    const W = state.war;
    for (const b of box.querySelectorAll("[data-tocw-war-reserve]")) {
      b.addEventListener("click", () => void warAct("reserve", { targetId: Number(b.getAttribute("data-tocw-war-reserve")) }));
    }
    for (const b of box.querySelectorAll("[data-tocw-war-release]")) {
      b.addEventListener("click", () => void warAct("release", { targetId: Number(b.getAttribute("data-tocw-war-release")) }));
    }
    for (const b of box.querySelectorAll("[data-tocw-war-unreserve]")) {
      b.addEventListener("click", () => void warAct("force_release", { targetId: Number(b.getAttribute("data-tocw-war-unreserve")) }));
    }
    for (const b of box.querySelectorAll("[data-tocw-war-attack]")) {
      b.addEventListener("click", () => warAttackWithReserve(Number(b.getAttribute("data-tocw-war-attack"))));
    }
    for (const b of box.querySelectorAll("[data-tocw-war-status]")) {
      b.addEventListener("click", () => void warAct("set_status", { status: b.getAttribute("data-tocw-war-status") }));
    }
    for (const b of box.querySelectorAll("[data-tocw-war-pledge]")) {
      b.addEventListener("click", () => void warAct("pledge", { pledge: b.getAttribute("data-tocw-war-pledge") }));
    }
    for (const b of box.querySelectorAll("[data-tocw-star]")) {
      b.addEventListener("click", () => {
        const name = b.getAttribute("data-tocw-star-name") || "";
        const result = toggleTarget(Number(b.getAttribute("data-tocw-star")), name);
        state.notice = starMessage(result, name);
        render();
      });
    }
    for (const b of box.querySelectorAll("[data-tocw-war-view]")) {
      b.addEventListener("click", () => {
        W.view = b.getAttribute("data-tocw-war-view") === "priority" ? "priority" : "all";
        gmSet(STORE.warView, W.view);
        render();
      });
    }
    for (const b of box.querySelectorAll("[data-tocw-war-dismiss]")) {
      b.addEventListener("click", () => {
        const what = b.getAttribute("data-tocw-war-dismiss");
        const st = W.st;
        if (what === "jump") W.dismissedJump = st?.me?.jumped?.id ?? null;
        if (what === "jumper") W.dismissedJumper = st?.me?.jumpedSomeone?.id ?? null;
        if (what === "released") W.dismissedReleased = warReleasedNotice(st?.me?.releasedBy)?.key ?? null;
        if (what === "status" || what === "flight") {
          const me = st?.me?.playerId;
          const myRes = (st?.reservations || []).find((r) => r.attackerId === me && r.targetId === st?.me?.targetId)
            ?? (st?.reservations || []).find((r) => r.attackerId === me);
          if (what === "status") W.dismissedStatus = warStatusUpdateNotice(myRes, Date.now())?.key ?? null;
          else W.dismissedFlight = warFlightUpdateNotice(myRes, Date.now())?.key ?? null;
        }
        render();
      });
    }
    document.getElementById("tocw-war-refresh")?.addEventListener("click", () => {
      W.scoreAt = 0;
      void warPoll({ fresh: true }).then(async () => {
        await Promise.all([warLoadScore(), warLoadFf()]);
        render();
      });
    });
  }

  // ── Attack page: one strip above Torn's fight window saying whose target this is ──────
  function warBannerHtml(b, nowMs) {
    if (!b) return "";
    if (b.kind === "stop") return `<div class="tocw-ab stop"><strong>${escapeHtml(b.text)}</strong></div>`;
    if (b.kind === "mine") {
      return `<div class="tocw-ab mine"><span class="tocw-ab-dot"></span><span style="flex:1;"><strong>${escapeHtml(b.text)}</strong> · <strong data-tocw-war-until="${nowMs + b.secondsLeft * 1000}">${warFormatCountdown(b.secondsLeft)}</strong> left · War Room</span><button class="tocw-wr-btn" data-tocw-ab-release>Release</button></div>`;
    }
    if (b.kind === "held") {
      return `<div class="tocw-ab held"><span class="tocw-ab-dot"></span><span style="flex:1;"><strong>${escapeHtml(b.text)}</strong> ${escapeHtml(b.detail)}</span></div>`;
    }
    return `<div class="tocw-ab free"><span class="tocw-ab-dot"></span><span style="flex:1;"><strong>Free</strong> · nobody holds this target · you hold ${b.held} of ${b.limit}</span>${b.reason
      ? `<span class="tocw-wr-fine">${escapeHtml(b.reason)}</span>`
      : `${b.releases ? `<span class="tocw-wr-fine warn">Releases ${escapeHtml(b.releases)}</span>` : ""}<button class="tocw-wr-btn red" data-tocw-ab-reserve>Reserve 5 min</button>`}</div>`;
  }

  function drawAttackBanner() {
    const W = state.war;
    const targetId = attackTargetFromUrl(location.href);
    let host = document.getElementById("tocw-ab-host");
    const b = targetId ? warBannerFor(W.st, targetId, Date.now()) : null;
    if (!b) {
      host?.remove();
      return;
    }
    if (!host) {
      host = document.createElement("div");
      host.id = "tocw-ab-host";
      const anchor = document.querySelector('[class*="playersModelWrap"], [class*="coreWrap"], #react-root, .content-wrapper') || document.body.firstChild;
      if (anchor?.parentNode) anchor.parentNode.insertBefore(host, anchor);
      else document.body.prepend(host);
    }
    host.innerHTML = warBannerHtml(b, Date.now());
    host.querySelector("[data-tocw-ab-release]")?.addEventListener("click", async () => {
      await warAct("release", { targetId });
      drawAttackBanner();
    });
    host.querySelector("[data-tocw-ab-reserve]")?.addEventListener("click", async () => {
      await warAct("reserve", { targetId });
      if (W.error) W.notice = null;
      drawAttackBanner();
    });
  }

  function startAttackBanner() {
    if (!attackTargetFromUrl(location.href) || !settings().sessionToken) return;
    const refresh = async () => {
      if (document.visibilityState !== "visible") return;
      await warPoll({ peek: true });
      drawAttackBanner();
    };
    void refresh();
    setInterval(refresh, WAR_ATTACK_PAGE_MS);
    setInterval(() => {
      const host = document.getElementById("tocw-ab-host");
      if (!host) return;
      for (const el of host.querySelectorAll("[data-tocw-war-until]")) {
        const at = Number(el.getAttribute("data-tocw-war-until"));
        if (Number.isFinite(at)) el.textContent = warFormatCountdown((at - Date.now()) / 1000);
      }
    }, 1000);
  }

  // The launcher's red "!" — something in the War Room wants you (null = nothing).
  function warAlert() {
    const st = state.war.st;
    if (!st?.room || !hasBank()) return null;
    if (warRulesOf(st).reached) return "War: Command's stop was reached";
    const jumped = st.me?.jumped && st.me.jumped.id !== state.war.dismissedJump ? st.me.jumped : null;
    if (warJumpTitle(jumped)) return `War: ${warJumpTitle(jumped)}`;
    const released = warReleasedNotice(st.me?.releasedBy);
    if (released && released.key !== state.war.dismissedReleased) return `War: ${released.text}`;
    return null;
  }

  // On the Chain tab during a war: one red pill that jumps to the War tab.
  function renderWarPill() {
    if (!warRoomOpen()) return "";
    const sc = state.war.score;
    const nowSec = Math.floor(Date.now() / 1000);
    let text = "War Room open";
    if (sc && sc.start > nowSec) text = `War vs ${sc.them.name} · starts in ${warFormatCountdown(sc.start - nowSec)}`;
    else if (sc) {
      const lead = sc.us.score - sc.them.score;
      text = `War ${lead >= 0 ? "+" : ""}${warFormatPoints(lead)} · ${warFormatPoints(sc.us.score)}–${warFormatPoints(sc.them.score)}`;
    }
    return `<button id="tocw-war-pill" type="button" class="tocw-war-pill">${escapeHtml(text)} ›</button>`;
  }

  // ---- v0.38.0 (WO-230): Torn's give-money page --------------------------------------
  // Faction → Controls → Give to User. Give money takes the amount off the member's own
  // balance whatever it is for, and Torn lets it go below zero. On 2026-12-26 a banker paid
  // the same request twice from this page. So: say when the amount is more than the member
  // has, say when the same amount was just sent to them, and list their last payouts.
  // Reads the page and Overseer's own records; fills the box when asked; never presses Give.
  const GIVE_PRESS_KEY = "tocw_give_presses";
  const GIVE_PRESS_MS = 30 * 60_000;   // a press on this browser counts as "just sent"
  const GIVE_REPEAT_MS = 60 * 60_000;  // a payout Overseer saw counts as "just sent"
  const GIVE_PAYOUTS_MS = 45_000;
  const GIVE_BALANCE_RE = /([^\n]*?)[`'’]s current balance is\s*(-?)\s*\$\s*(-?)\s*([\d,]+)/i;

  /** Torn's own line, "NAME`s current balance is $-3,130,030" → { name, balance }, else null. */
  function parseGiveBalance(text) {
    const m = String(text || "").match(GIVE_BALANCE_RE);
    if (!m) return null;
    const n = Number(m[4].replace(/,/g, ""));
    if (!Number.isSafeInteger(n)) return null;
    return { name: m[1].trim(), balance: m[2] || m[3] ? -n : n };
  }

  /** "CIPHERSTONE [3655635]" → { name, id }, else null. */
  function parseGiveMember(value) {
    const m = String(value || "").match(/^\s*(.*?)\s*\[(\d+)\]\s*$/);
    return m ? { name: m[1], id: Number(m[2]) } : null;
  }

  /**
   * What to say. `mode` is "give" | "add" | null (nothing picked). Warnings are for Give money
   * only: Add to balance is how a balance is put right.
   */
  function giveVerdict({ mode, balance, amount, memberId, payouts, presses, nowMs }) {
    const out = { over: 0, left: balance - amount, fill: null, repeat: null };
    if (mode !== "give" || !(amount > 0)) return out;
    if (amount > balance) {
      out.over = amount - Math.max(0, balance);
      if (balance > 0) out.fill = balance;
    }
    const seen = (payouts || [])
      .filter((p) => Number(p.amount) === amount && nowMs - Date.parse(p.at) < GIVE_REPEAT_MS)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
    const pressed = (presses || [])
      .filter((p) => p.id === memberId && p.amount === amount && nowMs - p.at >= 0 && nowMs - p.at < GIVE_PRESS_MS)
      .sort((a, b) => b.at - a.at)[0];
    if (seen) out.repeat = { kind: "seen", at: Date.parse(seen.at), by: seen.banker || null };
    else if (pressed) out.repeat = { kind: "pressed", at: pressed.at, by: null };
    return out;
  }

  function givePresses(nowMs = Date.now()) {
    const list = lsGet(GIVE_PRESS_KEY);
    return (Array.isArray(list) ? list : []).filter((p) => p && nowMs - Number(p.at) < GIVE_PRESS_MS);
  }
  function noteGivePress(id, amount, nowMs = Date.now()) {
    lsSet(GIVE_PRESS_KEY, [...givePresses(nowMs), { id, amount, at: nowMs }].slice(-20));
  }

  function onGivePage(loc) {
    return /\/factions\.php$/.test(loc.pathname) && /tab=controls/.test(loc.hash);
  }

  /** The money half of Torn's form, found by its wording rather than its class names. */
  function findGiveForm(root) {
    let best = null; // the SMALLEST match: a search box up the page also climbs to this text
    for (const input of root.querySelectorAll("input")) {
      if (input.type === "hidden" || input.type === "radio" || input.type === "checkbox" || input.closest("#tocw-give")) continue;
      if (parseGiveMember(input.value)) continue; // the member box, not the amount
      let box = input.parentElement;
      for (let i = 0; box && box !== root && i < 9; i++, box = box.parentElement) {
        const line = parseGiveBalance(giveText(box));
        if (!line) continue;
        const member = [...box.querySelectorAll("input")].map((x) => parseGiveMember(x.value)).find(Boolean);
        if (!member) continue;
        const radios = [...box.querySelectorAll('input[type="radio"]')];
        if (radios.length < 2) continue; // not wide enough yet to hold the two choices
        if (radios.length > 2) break;    // wide enough to hold the points half as well
        const picked = radios.find((r) => r.checked);
        const size = (box.textContent || "").length;
        if (!best || size < best.size) best = { size, box, input, member, balance: line.balance, mode: picked ? giveRadioMode(picked, box) : null };
        break;
      }
    }
    return best;
  }
  /** The box's text without our own panel (which also talks about balances). */
  function giveText(box) {
    const own = box.querySelector("#tocw-give");
    const text = box.textContent || "";
    return own ? text.replace(own.textContent || "", "") : text;
  }
  function giveRadioMode(radio, box) {
    const label = (radio.id && [...box.querySelectorAll("label")].find((l) => l.htmlFor === radio.id)) || radio.closest("label");
    const words = `${radio.id} ${radio.value} ${label ? label.textContent : radio.nextSibling?.textContent || ""}`;
    if (/add[\s-]*to[\s-]*balance/i.test(words)) return "add";
    return /give[\s-]*money/i.test(words) ? "give" : null;
  }

  const giveState = { memberId: 0, at: 0, loading: false, data: null, sig: "" };

  async function loadGivePayouts(id, force) {
    const G = giveState;
    if (G.memberId !== id) { G.memberId = id; G.at = 0; G.data = null; }
    if (!hasBank() || G.loading || (!force && Date.now() - G.at < GIVE_PAYOUTS_MS)) return;
    G.loading = true;
    G.at = Date.now();
    try {
      const data = await callFunction("member-bank", { action: "payouts", id });
      if (G.memberId === id) G.data = data && data.canView ? data : null;
    } catch {
      /* not a banker, an older server, offline: the balance warning needs none of it */
    } finally {
      G.loading = false;
      drawGivePanel();
    }
  }

  function givePanelHtml(form, amount, verdict, data, nowMs) {
    const name = escapeHtml(form.member.name);
    const when = (at) => agoText(new Date(at).toISOString(), nowMs);
    const parts = [`<div style="display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;"><strong style="color:#8ab8ff;letter-spacing:.05em;">OVERSEER</strong><span>${name} has <strong>${giveMoney(form.balance)}</strong></span></div>`];
    const alert = (html) => `<div role="alert" style="background:#3d1419;border:1px solid #8a2f36;border-radius:6px;padding:9px 10px;color:#ffd9d9;">${html}</div>`;
    if (verdict.repeat) {
      parts.push(alert(verdict.repeat.kind === "seen"
        ? `<strong>Already paid?</strong> ${name} was sent ${money(amount)} ${when(verdict.repeat.at)}${verdict.repeat.by ? ` by ${escapeHtml(verdict.repeat.by)}` : ""}. Only send it again if they are owed it twice.`
        : `<strong>Already pressed?</strong> You pressed Give Money for this same amount ${when(verdict.repeat.at)}. Check the faction news before pressing it again.`));
    }
    if (verdict.over > 0) {
      const short = form.balance > 0
        ? `That is ${money(verdict.over)} more than ${name} has.`
        : form.balance < 0
          ? `${name} has nothing left to withdraw, and is already ${money(-form.balance)} over.`
          : `${name} has nothing left to withdraw.`;
      parts.push(alert(`<strong>${short}</strong> Giving it takes them to ${giveMoney(verdict.left)}.
        <div style="margin-top:5px;">War pay or a gift? Use <strong>Add to balance</strong> first, then give it.</div>
        ${verdict.fill ? `<button type="button" id="tocw-give-fill" style="margin-top:8px;cursor:pointer;padding:7px 11px;border-radius:5px;border:0;background:#cf2f2f;color:#fff;font-weight:700;">Fill ${money(verdict.fill)} instead</button>` : ""}`));
    } else if (form.mode === "give" && amount > 0 && !verdict.repeat) {
      parts.push(`<div style="color:#7fe0b0;">Within balance. ${giveMoney(verdict.left)} left after this.</div>`);
    }
    if (data && data.payouts.length) {
      parts.push(`<div><div style="color:#9aa7b8;margin-bottom:3px;">Last payouts Overseer saw · ${money(data.total)} in ${Number(data.windowDays) || 30} days</div>${data.payouts.map((p) =>
        `<div style="display:flex;gap:8px;justify-content:space-between;border-top:1px solid #232c3a;padding:5px 0;"><span><strong>${money(p.amount)}</strong>${p.banker ? ` by ${escapeHtml(p.banker)}` : ""}${p.note ? ` <span style="color:#9aa7b8;">· ${escapeHtml(p.note)}</span>` : ""}${p.requested ? "" : ` <span style="color:#f0b54a;">· no request</span>`}</span><span style="color:#9aa7b8;white-space:nowrap;">${escapeHtml(agoText(p.at, nowMs))}</span></div>`).join("")}</div>`);
    }
    return parts.join("");
  }
  function giveMoney(n) { return n < 0 ? `−${money(-n)}` : money(n); }

  function drawGivePanel() {
    const old = document.getElementById("tocw-give");
    const form = onGivePage(location) ? findGiveForm(document.body) : null;
    if (!form) { old?.remove(); giveState.sig = ""; return; }
    const nowMs = Date.now();
    const amount = Number(String(form.input.value || "").replace(/[^\d]/g, "")) || 0;
    void loadGivePayouts(form.member.id, false);
    const data = giveState.memberId === form.member.id ? giveState.data : null;
    const verdict = giveVerdict({ mode: form.mode, balance: form.balance, amount, memberId: form.member.id, payouts: data?.payouts, presses: givePresses(nowMs), nowMs });
    const html = givePanelHtml(form, amount, verdict, data, nowMs);
    if (old && old.parentElement === form.box && giveState.sig === html) return;
    giveState.sig = html;
    let panel = old && old.parentElement === form.box ? old : null;
    if (!panel) {
      old?.remove();
      panel = document.createElement("div");
      panel.id = "tocw-give";
      panel.style.cssText = "clear:both;margin:10px;padding:10px 12px;background:#11161f;border:1px solid #2f3b4d;border-radius:8px;color:#e6ebf2;font:12px/1.45 Arial,Helvetica,sans-serif;display:flex;flex-direction:column;gap:8px;text-align:left;";
      form.box.appendChild(panel);
    }
    panel.innerHTML = html;
    panel.querySelector("#tocw-give-fill")?.addEventListener("click", () => {
      setNativeValue(form.input, String(verdict.fill));
      drawGivePanel();
    });
  }

  function startGiveWatch() {
    if (!/\/factions\.php$/.test(location.pathname)) return;
    const draw = () => {
      try { drawGivePanel(); } catch (error) { console.warn("[Torn Overseer Chain Watch] give-money panel", error); }
    };
    setInterval(() => { if (document.visibilityState === "visible") draw(); }, 1000);
    for (const type of ["input", "change"]) document.addEventListener(type, () => { if (onGivePage(location)) draw(); }, true);
    // Remember a press of Torn's own button, so the same amount again is questioned at once —
    // Overseer needs up to a minute to see a payment. Only watches; the press is the banker's.
    document.addEventListener("click", (event) => {
      if (!onGivePage(location)) return;
      const button = event.target?.closest?.("button, input[type=submit], a, [role=button]");
      if (!button || !/^\s*give money\s*$/i.test(button.value || button.textContent || "")) return;
      const form = findGiveForm(document.body);
      if (!form || form.mode !== "give" || !form.box.contains(button)) return;
      const amount = Number(String(form.input.value || "").replace(/[^\d]/g, "")) || 0;
      if (amount <= 0) return;
      const id = form.member.id;
      // After this press is handled, so the warning is about the NEXT one.
      setTimeout(() => { noteGivePress(id, amount); draw(); }, 0);
      setTimeout(() => void loadGivePayouts(id, true), 75_000);
    }, true);
    draw();
  }

  function startBankWatch() {
    const tick = () => {
      if (document.visibilityState === "visible") void pollBankQuietly();
    };
    setTimeout(tick, 4000);
    setInterval(tick, BANK_POLL_MS);
  }

  function maybeRunCompose() {
    if (!/\/messages\.php$/.test(location.pathname)) return;
    if (parseOvwToken(location.hash)) void runComposeFill();
  }

  function renderAccessHint() {
    if (!needsKey() && state.tornFailCount >= 3 && state.liveSource !== "torn") {
      return `<div class="tocw-alert">Your Torn key isn't returning live chain data — it likely needs <strong>faction API access</strong>. Ask leadership to enable it; until then the panel falls back to the Overseer cache, which lags and can't resolve names.</div>`;
    }
    return "";
  }

  // ---- v0.36.0 favourites: the ☆ buttons (War Room rows, Torn profile pages) and the
  // named list in Settings all edit the same hit list the HIT button cycles.
  const MAX_TARGETS = 50;

  function readTargetNames() {
    const value = gmGet(STORE.targetNames, {});
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  function isTarget(id) {
    return state.targetIds.includes(Number(id));
  }

  function saveTargets(names) {
    // Keep the HIT position on the same player where possible; restart if it fell off.
    if (state.targetIndex >= state.targetIds.length) state.targetIndex = 0;
    const keep = {};
    for (const id of state.targetIds) if (names[id]) keep[id] = names[id];
    gmSet(STORE.targetIds, state.targetIds.join(","));
    gmSet(STORE.targetIndex, state.targetIndex);
    gmSet(STORE.targetNames, keep);
  }

  /** Add or remove one player. Returns "added" | "removed" | "full" | "invalid". */
  function toggleTarget(id, name) {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) return "invalid";
    const names = readTargetNames();
    const at = state.targetIds.indexOf(n);
    if (at >= 0) {
      state.targetIds.splice(at, 1);
      if (at < state.targetIndex) state.targetIndex -= 1;
      delete names[n];
      saveTargets(names);
      return "removed";
    }
    if (state.targetIds.length >= MAX_TARGETS) return "full";
    state.targetIds.push(n);
    const clean = String(name || "").trim().slice(0, 40);
    if (clean) names[n] = clean;
    saveTargets(names);
    return "added";
  }

  /** Add several pasted ids (no names). Returns how many were new. */
  function addTargetIds(raw) {
    const names = readTargetNames();
    let added = 0;
    for (const n of parseTargetIds(raw)) {
      if (state.targetIds.length >= MAX_TARGETS) break;
      if (state.targetIds.includes(n)) continue;
      state.targetIds.push(n);
      added += 1;
    }
    if (added) saveTargets(names);
    return added;
  }

  function targetStarHtml(id, name, cls) {
    const on = isTarget(id);
    return `<button type="button" class="${cls}${on ? " on" : ""}" data-tocw-star="${Number(id)}" data-tocw-star-name="${escapeHtml(name || "")}" title="${on ? "Remove from your hit list" : "Add to your hit list"}" aria-pressed="${on}">${on ? "★" : "☆"}</button>`;
  }

  function starMessage(result, name) {
    const who = name || "That player";
    if (result === "added") return `${who} added to your hit list.`;
    if (result === "removed") return `${who} removed from your hit list.`;
    if (result === "full") return `Your hit list is full (${MAX_TARGETS}). Remove someone in Settings first.`;
    return "";
  }

  // FF Scouter stats for the hit list, cached like the War Room's.
  async function loadTargetFf() {
    const T = state.targetFf;
    const key = ffKey();
    const ids = state.targetIds.slice();
    if (!key || ids.length === 0 || T.loading) return false;
    const sig = [...ids].sort((a, b) => a - b).join(",") + "|" + keyTag(key);
    if (sig === T.sig && Date.now() - T.at < FF_TTL_MS) return false;
    T.loading = true;
    try {
      const next = {};
      for (let i = 0; i < ids.length; i += 100) {
        const url = new URL("https://ffscouter.com/api/v1/get-stats");
        url.searchParams.set("key", key);
        url.searchParams.set("targets", ids.slice(i, i + 100).join(","));
        const data = await requestJson(url.toString());
        if (data && typeof data === "object" && !Array.isArray(data) && data.error) {
          throw new Error(typeof data.error === "string" ? data.error : data.error?.message || "FF Scouter returned an error.");
        }
        Object.assign(next, parseFfStats(data));
      }
      T.map = next;
      T.error = null;
    } catch (error) {
      T.error = (error?.message || "FF Scouter didn't answer.") + (ffUsingPdaKey() ? " (Using your TornPDA key — register it once at ffscouter.com, or add your FF Scouter key below.)" : "");
    } finally {
      T.sig = sig;
      T.at = Date.now();
      T.loading = false;
    }
    return true;
  }

  function targetListHtml() {
    const ids = state.targetIds;
    const names = readTargetNames();
    const T = state.targetFf;
    const next = ids.length ? state.targetIndex % ids.length : -1;
    const rows = ids.map((id, i) => {
      const stat = T.map[id];
      const ff = stat
        ? `<span class="tocw-wr-tone ${warStatToneOf(stat.fairFight) || ""}">${stat.fairFight != null ? `FF ${stat.fairFight.toFixed(2)}` : ""}${stat.battleEstimateHuman ? ` · ~${escapeHtml(stat.battleEstimateHuman)}` : ""}</span>`
        : "";
      return `<div class="tocw-tgt-row">
        <span class="tocw-tgt-name">${profileLink(id, names[id] || `ID ${id}`)} <span class="tocw-muted">[${id}]</span>${i === next ? ` <span class="tocw-tgt-next">next</span>` : ""}</span>
        ${ff}
        <button type="button" class="small tocw-tgt-x" data-tocw-target-remove="${id}" title="Remove">✕</button>
      </div>`;
    }).join("");
    return `
      ${rows || `<div class="tocw-muted">No targets yet. Tap ☆ on a War Room row or on a player's Torn profile, or add IDs below.</div>`}
      ${T.error && ids.length ? `<div class="tocw-muted" style="color:#f0b45a;">FF Scouter: ${escapeHtml(T.error)}</div>` : ""}
      <div class="tocw-tgt-add">
        <input id="tocw-target-add" type="text" inputmode="numeric" placeholder="Add by player ID (paste several if you like)" />
        <button id="tocw-target-add-btn" class="small" type="button">Add</button>
      </div>
      <div class="tocw-muted">${ids.length}/${MAX_TARGETS} · the ⚔️ HIT button opens each one in turn.${ids.length ? ` <button id="tocw-target-reset" class="small" type="button">Restart</button>` : ""}</div>`;
  }

  function wireTargetList() {
    const host = document.getElementById("tocw-target-list");
    if (!host) return;
    const redraw = () => {
      host.innerHTML = targetListHtml();
      wireTargetList();
    };
    for (const b of host.querySelectorAll("[data-tocw-target-remove]")) {
      b.addEventListener("click", () => {
        toggleTarget(Number(b.getAttribute("data-tocw-target-remove")));
        redraw();
      });
    }
    const add = () => {
      const input = document.getElementById("tocw-target-add");
      const raw = input && "value" in input ? String(input.value) : "";
      const before = state.targetIds.length;
      const added = addTargetIds(raw);
      redraw();
      if (!added && raw.trim()) {
        const msg = document.createElement("div");
        msg.className = "tocw-muted";
        msg.textContent = before >= MAX_TARGETS ? `Your hit list is full (${MAX_TARGETS}).` : "No new player IDs found there.";
        host.appendChild(msg);
      }
    };
    document.getElementById("tocw-target-add-btn")?.addEventListener("click", add);
    document.getElementById("tocw-target-add")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        add();
      }
    });
    document.getElementById("tocw-target-reset")?.addEventListener("click", () => {
      state.targetIndex = 0;
      gmSet(STORE.targetIndex, 0);
      redraw();
    });
    void loadTargetFf().then((changed) => {
      if (changed && state.settingsOpen && document.getElementById("tocw-target-list") === host) redraw();
    });
  }

  // ☆ on a Torn profile page (profiles.php?XID=…). Torn builds the page after load, so
  // wait (briefly) for a place to put it. Placement is best-effort: if none of the
  // anchors appear, the button sits at the top of the content area.
  function maybeAddProfileStar() {
    if (!/\/profiles\.php$/.test(location.pathname)) return;
    const id = Number(new URLSearchParams(location.search).get("XID"));
    if (!Number.isInteger(id) || id <= 0) return;
    const nameNow = () => {
      const t = document.title.match(/^\s*(.+?)\s*\[(\d+)\]/);
      if (t && Number(t[2]) === id) return t[1];
      const h = document.querySelector("#skip-to-content");
      const m = h?.textContent?.match(/^\s*(.+?)'s Profile/i);
      return m ? m[1] : "";
    };
    const place = () => {
      if (document.getElementById("tocw-profile-star")) return true;
      const anchor = document.querySelector(".content-title") || document.querySelector("#skip-to-content")?.parentElement
        || document.querySelector(".profile-wrapper") || document.querySelector(".content-wrapper");
      if (!anchor) return false;
      const wrap = document.createElement("div");
      wrap.id = "tocw-profile-star";
      const draw = () => {
        const on = isTarget(id);
        wrap.style.cssText = "margin:6px 0;display:inline-block;";
        wrap.innerHTML = `<button type="button" class="tocw-profile-star${on ? " on" : ""}" aria-pressed="${on}" style="cursor:pointer;padding:4px 10px;border-radius:6px;border:1px solid ${on ? "#f2c94c" : "#7a2a2a"};background:${on ? "#2b2410" : "#3a1414"};color:${on ? "#f2c94c" : "#f3dede"};font-weight:700;font-size:12px;">${on ? "★ On your Overseer hit list" : "☆ Add to Overseer hit list"}</button><span class="tocw-profile-star-msg"></span>`;
        wrap.querySelector("button").addEventListener("click", () => {
          const name = nameNow();
          const result = toggleTarget(id, name);
          draw();
          const msg = wrap.querySelector(".tocw-profile-star-msg");
          if (msg && result === "full") msg.textContent = ` ${starMessage(result, name)}`;
          render();
        });
      };
      draw();
      if (anchor.classList?.contains("content-title") || anchor.querySelector?.("#skip-to-content")) anchor.appendChild(wrap);
      else anchor.insertBefore(wrap, anchor.firstChild);
      return true;
    };
    if (place()) return;
    const obs = new MutationObserver(() => {
      if (place()) obs.disconnect();
    });
    obs.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => obs.disconnect(), 20000);
  }

  // The HIT button cycles YOUR target list (player ids you set in Settings): each click
  // opens the next target's attack page and advances the loop. Turns big + red near the
  // drop. Falls back to a legacy target URL, or a "set your list" prompt when nothing's set.
  function renderHitButton(remaining) {
    const urgent = Boolean(state.chain?.active) && remaining > 0 && remaining <= 60;
    const ids = state.targetIds;
    if (ids.length > 0) {
      const idx = state.targetIndex % ids.length;
      const id = ids[idx];
      const pos = ids.length > 1 ? ` · ${idx + 1}/${ids.length}` : "";
      return `<button id="tocw-hit-next" type="button" class="tocw-hit${urgent ? " urgent" : ""}">${urgent ? "⚔️ HIT NOW" : "⚔️ Hit next"}<span class="tocw-hit-sub">→ target ${id}${pos}</span></button>`;
    }
    const url = effHitUrl();
    if (url) {
      return `<a id="tocw-hit" class="tocw-hit${urgent ? " urgent" : ""}" href="${escapeHtml(url)}" target="_self" rel="noreferrer noopener">${urgent ? "⚔️ HIT NOW" : "⚔️ Go hit"}</a>`;
    }
    return `<button id="tocw-hit-setup" type="button" class="tocw-hit tocw-hit--setup">⚙️ Set your target list</button>`;
  }

  // Open the current target's attack page and advance the loop (persisted, so the next
  // click — even after the page reloads on the attack screen — goes to the next one).
  function hitNextTarget() {
    const ids = state.targetIds;
    if (!ids.length) return;
    const idx = state.targetIndex % ids.length;
    const id = ids[idx];
    state.targetIndex = (idx + 1) % ids.length;
    gmSet(STORE.targetIndex, state.targetIndex);
    window.location.href = `https://www.torn.com/loader.php?sid=attack&user2ID=${id}`;
  }

  // Compact "on watch" view: a giant drop timer, hits, your pace, the HIT button, and
  // the handoff/your-shift banners — nothing else. For glance-and-hit during a shift.
  function renderFocus(chain, remaining, live, event, scheduledSeconds) {
    const cur = chain?.current || 0;
    const you = state.attacks?.pace?.you;
    const timerText = live ? duration(remaining) : (event ? `Starts in ${duration(scheduledSeconds)}` : "--");
    const label = live
      ? (chainWarmup() ? `Warm-up — ${CHAIN_WARMUP_HITS - cur} more to start` : "Drop timer")
      : (event ? "Next chain" : "No chain scheduled");
    return `
      ${renderWatchBanner()}
      ${renderHandoff()}
      <div class="tocw-focus">
        <div class="tocw-muted">${label}</div>
        <div class="tocw-focus-timer ${live ? timerUrgencyClass(remaining) : ""}" id="tocw-timer">${timerText}</div>
        ${live ? `<div class="tocw-focus-sub">Hits <strong>${cur}</strong>${you != null ? ` · You <strong>${you.toFixed(1)}</strong>/min` : ""}</div>` : ""}
      </div>
      ${renderHitButton(remaining)}
      <div class="tocw-actions" style="grid-template-columns:1fr 1fr;">
        <button id="tocw-refresh" class="primary" ${state.loading ? "disabled" : ""}>${state.loading ? "…" : "Refresh"}</button>
        <button id="tocw-settings">Settings</button>
      </div>
    `;
  }

  // Optional personal chain goal: progress + an ETA off the faction's recent pace. This
  // is a FACTION-total ETA (the whole chain reaching N), never a personal-bonus claim.
  function renderGoal(chain, attacks) {
    const goal = effGoal();
    if (!goal || !chain?.active) return "";
    const cur = chain.current || 0;
    const toGo = goal - cur;
    const eta = etaText(toGo, attacks?.pace?.faction);
    const pct = Math.max(0, Math.min(100, Math.round((cur / goal) * 100)));
    return `
      <div class="tocw-card">
        <div class="tocw-card-title">Goal ${goal.toLocaleString()}</div>
        <div>${cur.toLocaleString()} / ${goal.toLocaleString()}${toGo > 0 ? ` · ${toGo.toLocaleString()} to go${eta ? ` (${eta})` : ""}` : " ✅ reached"}</div>
        <div class="tocw-progress"><span style="width:${pct}%"></span></div>
      </div>
    `;
  }

  // Handoff readiness alert for the shift that's ending soon (see handoffStatus).
  function renderHandoff() {
    const h = handoffStatus();
    if (!h) return "";
    const inSecs = countdownSpan(h.endsIn);
    if (h.state === "gap") {
      return `<div class="tocw-alert bad">🚨 Handoff gap — no watcher after this shift (ends in ${inSecs}). Get it covered.</div>`;
    }
    if (h.state === "risk") {
      return `<div class="tocw-alert bad">🚨 Next watcher ${profileLink(h.id, h.name || "")} is ${escapeHtml(h.online || "not online")} — ping them (handoff in ${inSecs}).</div>`;
    }
    if (h.state === "unknown") {
      return `<div class="tocw-alert">⏱️ Handoff in ${inSecs} — ${profileLink(h.id, h.name || "the next watcher")} is up. Their online status is out of date, so check before you hand off.</div>`;
    }
    return `<div class="tocw-watch-banner on">✅ Handoff ready — ${profileLink(h.id, h.name || "")} is online (in ${inSecs})</div>`;
  }

  function renderLive(chain, remaining, bonus, bonusPct, current, next) {
    const attacks = state.attacks || { leaderboard: [], last: null, error: null };
    // Only claim the watcher isn't there when a recent reading actually says so. This read
    // the payload flag straight, so the usual case — an identity-only session, for which the
    // backend serves no roster and the flag is null — compared `null !== "Online"` and the
    // panel announced the current watcher was offline having never established anything.
    const currentStatus = current?.watcher_id ? statusInfo(current.watcher_id, current.watcher_online_status) : null;
    const currentOffline = statusIsOffline(currentStatus);
    const facPace = attacks?.pace?.faction;
    const bonusEta = bonus ? etaText(bonus.toGo, facPace) : "";
    const warm = chainWarmup();
    const toStart = warm ? CHAIN_WARMUP_HITS - chain.current : 0;
    return `
      <div class="tocw-card">
        <div class="tocw-grid">
          <div>
            <div class="tocw-muted">${warm ? "Warm-up ends in" : "Drop timer"}</div>
            <div class="tocw-big ${timerUrgencyClass(remaining)}" id="tocw-timer">${duration(remaining)}</div>
          </div>
          <div>
            <div class="tocw-muted">Hits</div>
            <div class="tocw-big">${chain.current}</div>
          </div>
        </div>
        ${warm ? `<div class="tocw-muted" style="margin-top:8px;">Not a chain yet — <strong>${toStart}</strong> more hit${toStart === 1 ? "" : "s"} inside the timer to start one.</div>` : ""}
        ${bonus ? `<div class="tocw-muted" style="margin-top:8px;">Next bonus: ${bonus.toGo} to ${bonus.target}${bonusEta ? ` (${bonusEta})` : ""}</div><div class="tocw-progress"><span style="width:${bonusPct}%"></span></div>` : ""}
      </div>
      ${renderHitButton(remaining)}
      ${renderGoal(chain, attacks)}
      ${renderHitPace(attacks)}
      ${renderHandoff()}
      <div class="tocw-card">
        <div class="tocw-card-title">Current watcher</div>
        ${renderWatcherLine(current, "No watcher assigned")}
        <div class="tocw-muted">${current ? `Shift ends ${tctTime(current.shift_end)}` : ""}</div>
      </div>
      <div class="tocw-card">
        <div class="tocw-card-title">Next watcher</div>
        ${renderWatcherLine(next, "No next watcher")}
        <div class="tocw-muted">${next ? `Starts ${tctTime(next.shift_start)}` : ""}</div>
      </div>
      ${currentOffline ? `<div class="tocw-alert bad">Current watcher is ${escapeHtml(currentStatus.status)}, not online.</div>` : ""}
      <div class="tocw-card">
        <div class="tocw-card-title">Last attack</div>
        ${attacks.last ? `<div>${attacks.last.attackerId ? profileLink(attacks.last.attackerId, rosterName(attacks.last.attackerId, attacks.last.attackerName)) : escapeHtml(attacks.last.attackerName)} vs ${escapeHtml(attacks.last.defenderName)} - ${elapsedSpan(attacks.last.timestamp)} ago</div>` : `<div class="tocw-muted">${escapeHtml(attacks.error || "Attack log unavailable.")}</div>`}
      </div>
      ${renderLeaderboard(attacks)}
    `;
  }

  // Resolve a player id to a real name using the roster the payload already sends
  // (signup.roster in token mode; watch.roster for managers). This upgrades a slot
  // stored as a bare "ID <n>" client-side, so names read right even before the backend
  // re-resolution deploys. Falls back to the stored name / id when the roster can't help.
  // OUR roster first. The backend's payload roster is empty for an identity-only session
  // whenever its 25s cache is cold, which is most of the time — that's why slots that used
  // to read "Alice" started reading "ID 12345". The locally-fetched roster doesn't have
  // that problem, so it wins; the payload roster stays as a fallback for keyless viewers.
  function rosterName(id, fallback) {
    const nid = Number(id);
    if (!Number.isFinite(nid) || nid <= 0) return fallback;
    const own = state.tornRoster?.[nid]?.name;
    if (own && !/^ID \d+$/.test(own)) return own;
    const roster = state.signup?.roster || state.watch?.roster || [];
    const member = roster.find((r) => Number(r.id) === nid);
    const name = member && typeof member.name === "string" ? member.name.trim() : "";
    return name && !/^ID \d+$/.test(name) ? name : fallback;
  }

  // (There is deliberately no age-blind rosterStatus() any more. Every caller of it was
  // about to assert something — a dot colour, an alert, a line pasted into faction chat —
  // and handing them a value with no age attached is how the panel came to call watchers
  // offline. statusInfo is the only way in.)

  // A member's name as a link to their Torn profile. Falls back to plain text when we have
  // no id to link to, so it's safe to use everywhere a name is rendered.
  function profileLink(id, name) {
    const nid = Number(id);
    const label = escapeHtml(name);
    if (!Number.isFinite(nid) || nid <= 0) return label;
    return `<a class="tocw-who" href="https://www.torn.com/profiles.php?XID=${nid}" target="_blank" rel="noreferrer noopener" title="Open ${label}'s profile">${label}</a>`;
  }

  // The common "dot + linked name + status" cell.
  function memberCell(id, fallbackName, statusRaw) {
    const info = statusInfo(id, statusRaw);
    const name = rosterName(id, fallbackName);
    // The dot carries the status as a tooltip so the word beside it can be dropped on
    // narrow screens without losing the information.
    return `<span class="tocw-dot ${statusDotClass(info)}" title="${escapeHtml(statusTitle(info))}"></span>${profileLink(id, name)}`;
  }

  function renderWatcherLine(shift, fallback) {
    if (!shift?.watcher_id) return `<div class="tocw-muted">${escapeHtml(fallback)}</div>`;
    const info = statusInfo(shift.watcher_id, shift.watcher_online_status);
    const name = rosterName(shift.watcher_id, shift.watcher_name || `ID ${shift.watcher_id}`);
    return `<div><span class="tocw-dot ${statusDotClass(info)}" title="${escapeHtml(statusTitle(info))}"></span><strong>${profileLink(shift.watcher_id, name)}</strong> <span class="tocw-muted">${escapeHtml(statusText(info))}</span></div>`;
  }

  function renderLeaderboard(attacks) {
    const rows = attacks?.leaderboard || [];
    // Torn's attacks feed only reaches back ~100 attacks. On a longer chain this board
    // covers a recent slice, and saying so beats letting the totals look simply wrong.
    const counted = attacks?.counted ?? null;
    const chainHits = state.chain?.active ? (state.chain.current || 0) : 0;
    const partial = counted != null && chainHits > 0 && counted < chainHits;
    return `
      <div class="tocw-card">
        <div class="tocw-card-title">Leaderboard${partial ? ` <span class="tocw-muted" style="font-weight:400;">— last ${counted} of ${chainHits} hits</span>` : ""}</div>
        ${rows.length ? `
          <div class="tocw-scroll-x">
            <table class="tocw-table">
              <thead><tr><th>Member</th><th>Hits</th><th>Respect</th><th>Avg</th></tr></thead>
              <tbody>
                ${rows.map((r) => `<tr><td>${r.playerId ? profileLink(r.playerId, rosterName(r.playerId, r.name)) : escapeHtml(r.name)}</td><td>${r.hits}</td><td>${r.respect.toFixed(1)}</td><td>${r.avg.toFixed(2)}</td></tr>`).join("")}
              </tbody>
            </table>
          </div>
        ` : `<div class="tocw-muted">${escapeHtml(attacks?.error || "No leaderboard data yet.")}</div>`}
      </div>
    `;
  }

  // A session-mode event whose sheet can no longer change: a frozen finalized
  // archive, or an imported historical event. Both are immutable server-side
  // (migration 0091), so every mutating action would 409 — the panel renders
  // them read-only instead of dangling buttons that only produce errors.
  function watchEventReadOnly(event) {
    if (!event) return false;
    return event.status === "frozen" || event.status === "imported" || Boolean(event.frozen_at);
  }

  function renderShifts() {
    if (panelMode() === "token") return renderSignupShifts();
    const event = state.watch?.event;
    if (!event) return "";
    const shifts = state.watch?.shifts || [];
    const viewer = state.watch?.viewer || {};
    const readOnly = watchEventReadOnly(event);
    return `
      <div class="tocw-card">
        <div class="tocw-card-title">Chainwatch shifts</div>
        ${readOnly ? `<div class="tocw-muted">🔒 ${event.status === "imported" ? "Imported chain" : "Chain finalized"} — this sheet is read-only.</div>` : ""}
        ${shifts.map((shift) => renderShiftRow(shift, viewer, readOnly)).join("")}
      </div>
    `;
  }

  function renderShiftRow(shift, viewer, readOnly) {
    const now = Date.now();
    const active = new Date(shift.shift_start).getTime() <= now && new Date(shift.shift_end).getTime() > now;
    const vid = viewer.player_id != null ? Number(viewer.player_id) : null;
    const mine = vid != null && (Number(shift.watcher_id) === vid || Number(shift.backup_watcher_id) === vid);
    return `
      <div class="tocw-row${active ? " active" : ""}${mine ? " mine" : ""}">
        <div class="tocw-muted">${shiftLabel(shift)}${mine ? `<span class="tocw-you">YOU</span>` : ""}</div>
        <div class="tocw-slots">
          ${renderSlot(shift, "main", viewer, readOnly)}
          ${renderSlot(shift, "backup", viewer, readOnly)}
        </div>
      </div>
    `;
  }

  // One watcher slot (main or backup) with its own claim/leave/assign/lock actions.
  // Locked slots are read-only for members (backend enforces too); a manager sees an
  // Unlock button. Every action button carries data-role so handleAction targets the
  // right slot.
  function renderSlot(shift, role, viewer, readOnly) {
    const isBackup = role === "backup";
    const watcherId = isBackup ? shift.backup_watcher_id : shift.watcher_id;
    const watcherName = isBackup ? shift.backup_watcher_name : shift.watcher_name;
    const onlineStatus = isBackup ? shift.backup_watcher_online_status : shift.watcher_online_status;
    const locked = Boolean(isBackup ? shift.backup_locked : shift.locked);
    const assigned = watcherId != null;
    const own = assigned && Number(watcherId) === Number(viewer.player_id);
    const canManage = Boolean(viewer.can_manage);
    const roleLabel = isBackup ? "Backup" : "Main";
    const btn = (act, label) => `<button class="small" data-tocw-action="${act}" data-shift="${shift.id}" data-role="${role}">${label}</button>`;

    // A finalized/imported event is immutable: show who filled each slot, but no
    // claim/assign/lock controls (they'd 409 server-side).
    const actions = [];
    if (readOnly) {
      // no actions — read-only archive
    } else if (locked) {
      if (canManage) actions.push(btn("unlock", "Unlock"));
    } else if (assigned) {
      if (canManage) actions.push(btn("assign", "Change"));
      if (canManage || own) actions.push(btn("clear", own && !canManage ? "Leave" : "Clear"));
      if (canManage) actions.push(btn("lock", "Lock"));
    } else {
      actions.push(canManage ? btn("assign", "Assign") : btn("signup", "Sign up"));
      if (canManage) actions.push(btn("lock", "Lock"));
    }

    const who = assigned
      ? `${memberCell(watcherId, watcherName || `ID ${watcherId}`, onlineStatus)} <span class="tocw-muted tocw-slot__status">${escapeHtml(statusText(statusInfo(watcherId, onlineStatus)))}</span>`
      : locked
        ? `<span class="tocw-muted">Locked</span>`
        : `<span class="tocw-muted">Open</span>`;

    return `
      <div class="tocw-slot tocw-slot--${role}">
        <span class="tocw-slot__role">${roleLabel}</span>
        <span class="tocw-slot__who">${locked ? "🔒 " : ""}${who}</span>
        <span class="tocw-slot__actions">${actions.join("")}</span>
      </div>
    `;
  }

  // --- Token mode (anon signup via link) --------------------------------------

  function renderSignupShifts() {
    const signup = state.signup;
    if (!signup || !signup.event) return "";
    // A keyless caller gets an event stub with needs_verification and NO shifts. Rendering
    // the card anyway produced an empty sheet under a "Signups are closed for this chain"
    // note — which is not what's happening. The key gate above already says what to do.
    if (signup.needs_verification) return "";
    const shifts = signup.shifts || [];
    const identity = getSignupIdentity();
    const canClaim = Boolean(signup.can_claim);
    const phase = signup.event.phase;
    // A frozen event is a finalized archive (read-only). Distinguish it from an
    // ordinary closed/draft sheet so the panel reads as "locked record", not
    // "you missed signups".
    const closedNote = canClaim
      ? ""
      : phase === "frozen"
        ? `<div class="tocw-muted">🔒 This chain is finalized — the sheet is read-only.</div>`
        : phase === "draft"
          ? `<div class="tocw-muted">This chain hasn't been published yet.</div>`
          : `<div class="tocw-muted">Signups are closed for this chain.</div>`;
    return `
      <div class="tocw-card">
        <div class="tocw-card-title">Chainwatch shifts</div>
        ${identity && identity.id != null
          ? `<div class="tocw-muted">Signed in as ${profileLink(identity.id, rosterName(identity.id, identity.name || `ID ${identity.id}`))} ✓</div>`
          : canClaim
            ? `<div class="tocw-muted">Signing up verifies you with your Torn key${settings().tornKey || settings().sessionToken ? "" : " — add it in Settings"}.</div>`
            : ""}
        ${shifts.map((shift) => {
          const now = Date.now();
          const active = new Date(shift.shift_start).getTime() <= now && new Date(shift.shift_end).getTime() > now;
          const vid = identity && identity.id != null ? Number(identity.id) : null;
          const mine = vid != null && (Number(shift.main?.watcher_id) === vid || Number(shift.backup?.watcher_id) === vid);
          return `
          <div class="tocw-row${active ? " active" : ""}${mine ? " mine" : ""}">
            <div class="tocw-muted">${shiftLabel(shift)}${mine ? `<span class="tocw-you">YOU</span>` : ""}</div>
            <div class="tocw-slots">
              ${renderSignupSlot(shift, "main", canClaim, identity)}
              ${renderSignupSlot(shift, "backup", canClaim, identity)}
            </div>
          </div>
        `;
        }).join("")}
        ${closedNote}
      </div>
    `;
  }

  function renderSignupSlot(shift, role, canClaim, identity) {
    const slot = (role === "backup" ? shift.backup : shift.main) || {};
    const roleLabel = role === "backup" ? "Backup" : "Main";
    const filled = Boolean(slot.filled);
    const locked = Boolean(slot.locked);
    const mine = filled && identity && identity.id != null && Number(slot.watcher_id) === Number(identity.id);
    const btn = (act, label) => `<button class="small" data-tocw-action="${act}" data-shift="${shift.id}" data-role="${role}">${label}</button>`;

    const actions = [];
    if (!locked && canClaim) {
      if (!filled) actions.push(btn("signup", "Sign up"));
      else if (mine) actions.push(btn("release", "Leave"));
    }

    const who = filled
      ? `${memberCell(slot.watcher_id, slot.watcher_name || `ID ${slot.watcher_id}`, slot.online_status)}${slot.verified ? "" : ` <span class="tocw-muted">(unverified)</span>`}`
      : locked
        ? `<span class="tocw-muted">Locked</span>`
        : `<span class="tocw-muted">Open</span>`;

    return `
      <div class="tocw-slot tocw-slot--${role}">
        <span class="tocw-slot__role">${roleLabel}</span>
        <span class="tocw-slot__who">${locked ? "🔒 " : ""}${who}</span>
        <span class="tocw-slot__actions">${actions.join("")}</span>
      </div>
    `;
  }

  async function handleSignupAction(btn) {
    const action = btn.getAttribute("data-tocw-action");
    const shiftId = Number(btn.getAttribute("data-shift"));
    const role = btn.getAttribute("data-role") === "backup" ? "backup" : "main";
    try {
      // Both claim and release authenticate with the key/session: the backend records
      // (and later releases) a verified member claim under the real Torn id, and
      // rejects a session whose faction doesn't match this event's faction.
      if (action === "signup") {
        const session = await ensureVerifiedSession();
        state.signup = await callSignup("claim", { shift_id: shiftId, role }, session);
        state.notice = role === "backup" ? "Backup slot claimed (verified)." : "Shift claimed (verified).";
      } else if (action === "release") {
        const session = await ensureVerifiedSession();
        state.signup = await callSignup("release", { shift_id: shiftId, role }, session);
        state.notice = "Slot released.";
      }
      render();
    } catch (e) {
      state.error = e.message || "Action failed.";
      render();
    }
  }

  async function handleAction(btn) {
    // Token mode uses the public chain-signup endpoints, not the session chain-watch.
    if (panelMode() === "token") return handleSignupAction(btn);
    const action = btn.getAttribute("data-tocw-action");
    const shiftId = Number(btn.getAttribute("data-shift"));
    const role = btn.getAttribute("data-role") === "backup" ? "backup" : "main";
    // Locked out until the script is updated — the backend advertised a higher
    // min_script_version, so mutations may be rejected or behave unexpectedly.
    if (state.scriptTooOld) {
      state.error = "Update the Chain Watch script to continue — it's too old for the current site.";
      state.notice = null;
      render();
      return;
    }
    // A finalized/imported event is immutable server-side; block the doomed call
    // from a stale button and say why (schedule is exempt — it starts a NEW event).
    if (action !== "schedule" && watchEventReadOnly(state.watch?.event)) {
      state.error = "This chain is finalized — the sheet is read-only.";
      state.notice = null;
      render();
      return;
    }
    try {
      if (action === "signup") {
        state.watch = await callFunction("chain-watch", { action: "signup", shift_id: shiftId, role });
        state.notice = role === "backup" ? "Backup slot claimed." : "Shift claimed.";
      } else if (action === "assign" || action === "clear") {
        // Both open an inline card; submitSlotAction performs the call. Assign picks from
        // the roster we already hold rather than asking for an exact name from memory.
        openSlotAction(action, shiftId, role);
        return;
      } else if (action === "lock" || action === "unlock") {
        state.watch = await callFunction("chain-watch", {
          action: action === "lock" ? "lock_slot" : "unlock_slot",
          shift_id: shiftId,
          role,
        });
        state.notice = action === "lock" ? "Slot locked." : "Slot unlocked.";
      } else if (action === "schedule") {
        // Opens the inline form; submitScheduleForm does the save (a DRAFT — publishing
        // and minting the public link stays on the site, so the script never creates a
        // half-configured live event).
        state.scheduleOpen = true;
        state.scheduleForm.error = null;
      }
      render();
    } catch (e) {
      state.error = e.message || "Action failed.";
      render();
    }
  }

  // --- Inline slot actions (assign / clear) --------------------------------------------
  // These replaced window.prompt + window.confirm. Both were rough on PDA — native dialogs
  // over a webview — but the real problem was "type the member's EXACT name", which fails
  // on a typo, on capitalisation, and on any name with punctuation, with an alert() as the
  // only feedback. We already hold the full roster (fetched with the member's own key), so
  // the right interaction is picking from it, not retyping it from memory.

  // The roster as a sorted list. Prefers the one we fetched ourselves, since the backend's
  // is manager-only and usually empty for an identity-only session.
  function rosterList() {
    const own = state.tornRoster;
    if (own && Object.keys(own).length) {
      return Object.entries(own)
        .map(([id, m]) => ({ id: Number(id), name: m?.name || `ID ${id}`, status: m?.status ?? null }))
        .sort((a, b) => a.name.localeCompare(b.name));
    }
    const payload = state.signup?.roster || state.watch?.roster || [];
    return payload
      .map((m) => ({ id: Number(m?.id), name: String(m?.name ?? `ID ${m?.id}`), status: m?.online_status ?? null }))
      .filter((m) => Number.isFinite(m.id) && m.id > 0)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  // Name substring OR id prefix, so both "ali" and "1234" narrow the list.
  function filterRoster(list, query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return list;
    return list.filter((m) => m.name.toLowerCase().includes(q) || String(m.id).startsWith(q));
  }

  function openSlotAction(kind, shiftId, role) {
    state.slotAction = { kind, shiftId, role, query: "", error: null, busy: false };
    render();
  }

  function closeSlotAction() {
    state.slotAction = null;
    render();
  }

  function slotActionShift() {
    const sa = state.slotAction;
    if (!sa) return null;
    return (state.watch?.shifts || []).find((s) => Number(s.id) === Number(sa.shiftId)) || null;
  }

  function slotActionLabel() {
    const sa = state.slotAction;
    const shift = slotActionShift();
    const when = shift ? `${hhmmTct(shift.shift_start)}–${hhmmTct(shift.shift_end)} TCT` : "this shift";
    return `${sa.role === "backup" ? "Backup" : "Main"} · ${when}`;
  }

  function renderSlotActionForm() {
    const sa = state.slotAction;
    if (!sa) return "";
    const shift = slotActionShift();
    const heldId = shift ? (sa.role === "backup" ? shift.backup_watcher_id : shift.watcher_id) : null;
    const heldName = shift ? (sa.role === "backup" ? shift.backup_watcher_name : shift.watcher_name) : null;
    const err = sa.error ? `<div class="tocw-alert bad" style="margin-bottom:8px;">${escapeHtml(sa.error)}</div>` : "";

    if (sa.kind === "clear") {
      // Names the person and the slot, which a bare "Clear this chainwatch slot?" never did.
      const who = heldId ? rosterName(heldId, heldName || `ID ${heldId}`) : "this slot";
      return `
        <div class="tocw-card" style="border-color:#651922;">
          <div class="tocw-card-title">Clear ${escapeHtml(slotActionLabel())}?</div>
          <div class="tocw-muted">This removes <strong>${escapeHtml(who)}</strong> from the slot. They can be reassigned afterwards.</div>
          <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px;">
            <button id="tocw-slot-cancel" class="small">Cancel</button>
            <button id="tocw-slot-confirm" class="small primary" ${sa.busy ? "disabled" : ""}>${sa.busy ? "Clearing…" : "Clear slot"}</button>
          </div>
        </div>
      `;
    }

    const all = rosterList();
    const matches = filterRoster(all, sa.query);
    const shown = matches.slice(0, 30);
    const idQuery = /^\d{1,10}$/.test(sa.query.trim()) ? Number(sa.query.trim()) : null;
    return `
      <div class="tocw-card tocw-settings" style="border-color:#3a5573;">
        <div class="tocw-card-title">Assign ${escapeHtml(slotActionLabel())}</div>
        ${err}
        <label style="margin-bottom:8px;">Search the roster <span class="tocw-muted">— name or player ID</span>
          <input id="tocw-slot-search" value="${escapeHtml(sa.query)}" placeholder="Start typing a name…" autocomplete="off" />
        </label>
        ${all.length
          ? `<div class="tocw-picker">
              ${shown.map((m) => `
                <button type="button" class="tocw-pick" data-tocw-pick="${m.id}" ${sa.busy ? "disabled" : ""}>
                  <span class="tocw-dot ${statusClass(m.status)}" title="${escapeHtml(m.status || "Status unknown")}"></span>
                  <span class="tocw-pick__name">${escapeHtml(m.name)}</span>
                  <span class="tocw-muted">${m.id}</span>
                </button>`).join("")}
              ${matches.length > shown.length ? `<div class="tocw-muted" style="padding:6px 2px;">+${matches.length - shown.length} more — keep typing to narrow it.</div>` : ""}
              ${!matches.length ? `<div class="tocw-muted" style="padding:6px 2px;">No member matches that.${idQuery ? "" : " You can also type a player ID."}</div>` : ""}
            </div>`
          : `<div class="tocw-muted">No roster loaded — your key may lack faction access. You can still assign by player ID.</div>`}
        ${idQuery && !matches.some((m) => m.id === idQuery)
          ? `<button type="button" class="tocw-pick" data-tocw-pick="${idQuery}" style="margin-top:6px;">Assign player ID <strong>${idQuery}</strong></button>`
          : ""}
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px;">
          <button id="tocw-slot-cancel" class="small">Cancel</button>
        </div>
      </div>
    `;
  }

  async function submitSlotAction(watcherId) {
    const sa = state.slotAction;
    if (!sa || sa.busy) return;
    sa.busy = true;
    sa.error = null;
    render();
    try {
      if (sa.kind === "clear") {
        state.watch = await callFunction("chain-watch", { action: "clear", shift_id: sa.shiftId, role: sa.role });
        state.notice = "Slot cleared.";
      } else {
        state.watch = await callFunction("chain-watch", {
          action: "assign", shift_id: sa.shiftId, watcher_id: Number(watcherId), role: sa.role,
        });
        state.notice = "Slot assigned.";
      }
      state.slotAction = null;
    } catch (e) {
      sa.busy = false;
      sa.error = e.message || "Action failed.";
    }
    render();
  }

  // Validate the schedule form's three fields, returning either the payload or the first
  // problem. Pure, so it's unit-testable and shared by the form and any caller.
  function validateSchedule(title, startRaw, durationRaw) {
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) return { error: "Give the chain a title." };
    const iso = parseTctInput(String(startRaw || ""));
    if (!iso) return { error: "Start time must look like 2026-08-14 20:00 (TCT)." };
    const hours = Number(durationRaw);
    if (!Number.isInteger(hours) || hours < 1 || hours > 24) {
      return { error: "Duration must be a whole number of hours, 1 to 24." };
    }
    return { value: { title: cleanTitle.slice(0, 80), starts_at: iso, duration_hours: hours } };
  }

  // Inline scheduling form, replacing three chained window.prompt() calls. Those were
  // rough on mobile/PDA, and cancelling at the third step silently threw away the first
  // two answers. This keeps what you typed, validates in place, and shows the error next
  // to the fields instead of in an alert().
  function renderScheduleForm() {
    if (!state.scheduleOpen) return "";
    const f = state.scheduleForm;
    return `
      <div class="tocw-card tocw-settings" style="border-color:#3a5573;">
        <div class="tocw-card-title">Schedule a chain (draft)</div>
        ${f.error ? `<div class="tocw-alert bad" style="margin-bottom:8px;">${escapeHtml(f.error)}</div>` : ""}
        <label>Title
          <input id="tocw-sched-title" value="${escapeHtml(f.title)}" placeholder="Chain Night" />
        </label>
        <label>Start (TCT / UTC)
          <input id="tocw-sched-start" value="${escapeHtml(f.start)}" placeholder="YYYY-MM-DD HH:mm" />
        </label>
        <label>Duration (hours)
          <input id="tocw-sched-hours" type="number" min="1" max="24" step="1" value="${escapeHtml(f.hours)}" />
        </label>
        <div class="tocw-muted" style="margin-bottom:8px;">Creates a draft — publish it on the Overseer site to open signups and mint the link.</div>
        <div style="display:flex;gap:8px;justify-content:flex-end;">
          <button id="tocw-sched-cancel" class="small">Cancel</button>
          <button id="tocw-sched-save" class="small primary">Create draft</button>
        </div>
      </div>
    `;
  }

  // Read the form back into state so a re-render (poll, tick) never discards typing.
  function captureScheduleForm() {
    if (!state.scheduleOpen) return;
    const t = document.getElementById("tocw-sched-title");
    const s = document.getElementById("tocw-sched-start");
    const h = document.getElementById("tocw-sched-hours");
    if (t) state.scheduleForm.title = String(t.value);
    if (s) state.scheduleForm.start = String(s.value);
    if (h) state.scheduleForm.hours = String(h.value);
  }

  async function submitScheduleForm() {
    captureScheduleForm();
    const f = state.scheduleForm;
    const res = validateSchedule(f.title, f.start, f.hours);
    if (res.error) {
      f.error = res.error;
      render();
      return;
    }
    try {
      state.watch = await callFunction("chain-watch", { action: "save_event", ...res.value, draft: true });
      state.scheduleOpen = false;
      state.scheduleForm = { title: "", start: "", hours: "6", error: null };
      state.notice = "Draft chain created — publish it on the Overseer site to open signups and mint the link.";
    } catch (e) {
      f.error = e.message || "Could not create the draft.";
    }
    render();
  }

  // Parse "YYYY-MM-DD HH:mm" (TCT/UTC unless an explicit offset is given) → ISO, or null.
  //
  // The shape MUST be checked before handing anything to Date. V8's parser is lenient to
  // the point of being dangerous here: new Date("garbage:00Z") returns 1 Jan 2000 rather
  // than an invalid date, so the previous version silently accepted any typo and scheduled
  // the chain for the year 2000. It also rolls 2026-02-31 forward into March instead of
  // rejecting it, so the fields are round-tripped below.
  function parseTctInput(value) {
    const clean = String(value || "").trim().replace(" ", "T");
    const m = clean.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(:\d{2})?(Z|[+-]\d{2}:?\d{2})?$/i);
    if (!m) return null;
    const iso = `${clean}${m[6] ? "" : ":00"}${m[7] ? "" : "Z"}`;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    // With no explicit offset the input is UTC, so the UTC fields must match what was
    // typed — this is what rejects 2026-02-31 rather than quietly moving it to 3 March.
    if (!m[7]) {
      if (
        d.getUTCFullYear() !== Number(m[1]) ||
        d.getUTCMonth() + 1 !== Number(m[2]) ||
        d.getUTCDate() !== Number(m[3]) ||
        d.getUTCHours() !== Number(m[4]) ||
        d.getUTCMinutes() !== Number(m[5])
      ) return null;
    }
    return d.toISOString();
  }

  // Paste-ready status block for faction chat: state of the chain + coverage at a
  // glance so a manager can drop it in and everyone knows what's needed.
  async function copySummary() {
    const event = state.watch?.event || state.signup?.event;
    const chain = state.chain;
    const { current, next } = currentAndNextShift();
    const gaps = coverageGaps();
    const h = handoffStatus();
    const lines = ["🔗 Chain Watch"];
    if (chain?.active) lines.push(`LIVE: ${chain.current} hits · ${duration(chainRemaining())} to drop`);
    else if (event) lines.push(`Next: ${event.title} — ${tctTime(event.starts_at, true)}`);
    else lines.push("No chain scheduled");
    // Pasted into faction chat, so it must not accuse anyone of being away on a reading
    // we can't stand behind — statusText says "Unknown" rather than repeating a stale one.
    lines.push(current?.watcher_id
      ? `On watch: ${rosterName(current.watcher_id, current.watcher_name || `ID ${current.watcher_id}`)} (${statusText(statusInfo(current.watcher_id, current.watcher_online_status))})`
      : "On watch: nobody ⚠️");
    lines.push(next?.watcher_id
      ? `Next: ${rosterName(next.watcher_id, next.watcher_name || `ID ${next.watcher_id}`)} @ ${tctTime(next.shift_start)} (${statusText(statusInfo(next.watcher_id, next.watcher_online_status))})`
      : "Next: unassigned ⚠️");
    if (h && h.state === "risk") lines.push(`🚨 Handoff: ${h.name} isn't online`);
    if (h && h.state === "gap") lines.push("🚨 Handoff: no watcher after the current shift");
    if (gaps.length) lines.push(`⚠️ Unmanned: ${gaps.slice(0, 6).map((iso) => tctTime(iso).replace(" TCT", "")).join(", ")} TCT`);
    const text = lines.join("\n");
    try {
      await navigator.clipboard.writeText(text);
      state.notice = "Status copied — paste it in faction chat.";
    } catch {
      state.notice = text;
    }
    render();
  }

  // Should "Connection & setup" render expanded? Open it when there's no key (the key
  // field is the one thing that member needs, and burying it at the bottom of a collapsed
  // section made them hunt for it), when something sent them here to set the key, or when
  // they had it open before the last rebuild.
  function connectionOpen() {
    return needsKey() || state.settingsExpandConnection || state.connectionWasOpen;
  }

  // Settings render INSIDE the panel body (not a floating modal) — so they inherit the
  // panel's z-index + drag, and work on mobile where a modal was buried behind the
  // full-width panel. Same input ids as before; wireSettings() attaches the handlers.
  function renderSettingsBody() {
    const cfg = settings();
    return `
      <div class="tocw-settings">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;">
        <div style="font-weight:800;font-size:17px;">Settings</div>
        <button id="tocw-set-back" class="small">← Back</button>
      </div>

      <div style="padding:10px;border:1px solid #333;border-radius:8px;">
        <div style="font-weight:700;font-size:14px;margin-bottom:6px;">Your hit list</div>
        <div id="tocw-target-list">${targetListHtml()}</div>
        ${effHitUrl() ? `
          <div class="tocw-muted" style="margin-top:8px;border-top:1px solid #2b3d52;padding-top:8px;">
            You still have an old single-target link saved from before the list existed:
            <code style="word-break:break-all;">${escapeHtml(effHitUrl())}</code>.
            It's only used when the list above is empty. Nothing writes it any more, so it was
            invisible until now.
            <button id="tocw-hit-url-clear" class="small" type="button" style="margin-top:6px;">Forget it</button>
          </div>` : ""}
      </div>

      <div style="margin-top:10px;padding:10px;border:1px solid #333;border-radius:8px;">
        <div style="font-weight:700;font-size:14px;">Watcher alarms <span class="tocw-muted" style="font-weight:400;">— ${state.alarm ? "ON" : "OFF"}</span></div>
        <div class="tocw-muted" style="margin:2px 0 8px;">
          Turn alarms on/off with the ${state.alarm ? "🔔" : "🔕"} button in the header (that's the master switch).
          These control what fires when they're on — alerts near the chain drop and before + at your own shift.
        </div>
        <label class="tocw-check"><input type="checkbox" id="tocw-set-alarm-sound" ${state.alarmSound ? "checked" : ""} /> Sound (beep)</label>
        <label class="tocw-check"><input type="checkbox" id="tocw-set-alarm-vibrate" ${state.alarmVibrate ? "checked" : ""} /> Vibrate (mobile / PDA)</label>
        <label class="tocw-check"><input type="checkbox" id="tocw-set-alarm-flash" ${state.alarmFlash ? "checked" : ""} /> Visual flash</label>
        <label class="tocw-check"><input type="checkbox" id="tocw-set-alarm-notify" ${state.alarmNotify ? "checked" : ""} /> Desktop notification</label>
        <label class="tocw-check"><input type="checkbox" id="tocw-set-alarm-voice" ${state.alarmVoice ? "checked" : ""} /> Voice countdown (speak alerts)</label>
        <div class="grid" style="margin-top:8px;">
          <label>Sound
            <select id="tocw-set-alarm-tone">
              ${ALARM_TONES.map((t) => `<option value="${t}" ${state.alarmTone === t ? "selected" : ""}>${t[0].toUpperCase()}${t.slice(1)}</option>`).join("")}
            </select>
          </label>
          <label>Volume
            <input id="tocw-set-alarm-volume" type="range" min="0" max="100" value="${Math.round(state.alarmVolume * 100)}" />
          </label>
        </div>
        <label style="margin-top:8px;">Drop alerts at (seconds to drop) <span class="tocw-muted">— blank = faction default</span>
          <input id="tocw-set-alarm-thresholds" value="${escapeHtml(state.thresholdsPref)}" placeholder="${escapeHtml((cleanThresholdArray(state.factionConfig?.drop_thresholds) || DEFAULT_DROP_THRESHOLDS).join(", "))}" />
        </label>
        <label class="tocw-check" style="margin-top:8px;"><input type="checkbox" id="tocw-set-wakelock" ${state.wakeLockEnabled ? "checked" : ""} /> Keep screen awake while on watch</label>
        <label class="tocw-check"><input type="checkbox" id="tocw-set-autofocus" ${state.autoFocus ? "checked" : ""} /> Auto-focus mode when on watch</label>
        <label class="tocw-check"><input type="checkbox" id="tocw-set-celebrate" ${state.celebrate ? "checked" : ""} /> Celebrate bonus milestones</label>
        <button id="tocw-alarm-test" class="small" style="margin-top:6px;">Test alarm</button>
      </div>
      ${leaderSettingVisible() ? `
      <div style="margin-top:10px;padding:10px;border:1px solid #333;border-radius:8px;">
        <label class="tocw-check"><input type="checkbox" id="tocw-set-leader" ${readBool(STORE.leaderTools, true) ? "checked" : ""} ${leaderExtensionHere() ? "disabled" : ""} /> Command bar and Compose tools on Torn's pages</label>
        ${leaderExtensionHere() ? `<div class="tocw-muted">The Overseer browser extension shows these for you.</div>` : ""}
      </div>` : ""}
      <div style="margin-top:10px;padding:10px;border:1px solid #333;border-radius:8px;">
        ${state.factionConfig && (state.factionConfig.chain_goal || state.factionConfig.drop_thresholds)
          ? `<div class="tocw-muted" style="margin-bottom:8px;">Your faction has set watcher defaults (thresholds / goal). Leave a field blank to use them.</div>`
          : ""}
        <label>Chain goal (hits, 0 = off) <span class="tocw-muted">— blank = faction</span>
          <input id="tocw-set-goal" type="number" min="0" step="100" value="${state.chainGoalPref || ""}" placeholder="${Number(state.factionConfig?.chain_goal) > 0 ? Number(state.factionConfig.chain_goal) : "e.g. 5000"}" />
        </label>
        ${state.watch?.viewer?.can_manage ? `
          <div style="margin-top:4px;border-top:1px solid #2b3d52;padding-top:8px;">
            <div style="font-weight:700;">Faction defaults (managers)</div>
            <div class="tocw-muted" style="margin:2px 0 6px;">Push your current thresholds + goal as the faction defaults — every member's panel adopts them (each member can still override). The HIT target stays per-member.</div>
            <button id="tocw-save-faction-config" class="small">Save thresholds + goal as faction defaults</button>
          </div>` : ""}
      </div>

      <details id="tocw-conn-details" ${connectionOpen() ? "open" : ""} style="margin-top:10px;">
        <summary class="tocw-muted" style="cursor:pointer;font-weight:700;">Connection &amp; setup</summary>
        <div style="margin-top:10px;">
          <label>Torn API key ${pdaApiKey() ? "(provided by TornPDA)" : ""} <span class="tocw-muted">— connects your site session AND fetches the live chain/leaderboard for zero-lag data</span>
            <input id="tocw-set-torn-key" type="password" value="${escapeHtml(pdaApiKey() && cfg.tornKey === pdaApiKey() ? "" : cfg.tornKey)}" autocomplete="off" placeholder="${pdaApiKey() ? "Using the TornPDA key" : "Limited-access Torn API key"}" />
          </label>
          <label>FF Scouter key ${pdaApiKey() ? "(TornPDA key used when blank)" : ""} <span class="tocw-muted">— optional; shows stat estimates on War tab targets and your hit list. Use a Limited Torn key you've registered once at ffscouter.com. Sent only to ffscouter.com.${pdaApiKey() ? " On TornPDA it's kept on this phone for your account; Full-access keys are refused." : ""}</span>
            <input id="tocw-set-ff-key" type="password" value="${escapeHtml(savedFfKey())}" autocomplete="off" placeholder="${pdaApiKey() ? "Using the TornPDA key" : "Your FF Scouter-registered key"}" />
          </label>
          ${savedFfKey() ? `<button id="tocw-ff-clear" class="small" type="button" style="margin:-4px 0 8px;">Clear FF Scouter key</button>` : ""}
          <label>Site session token
            <input id="tocw-set-session" type="password" value="${escapeHtml(cfg.sessionToken)}" autocomplete="off" />
          </label>
          <div style="margin-top:10px;padding:10px;border:1px solid #333;border-radius:8px;">
            <div style="font-weight:700;">Signup link (token mode)</div>
            <div class="tocw-muted" style="margin:4px 0 8px;">
              ${cfg.signupToken
                ? "Linked to a signup event. Paste a different link to switch events. Signing up uses your Torn key to verify your faction."
                : "Paste a chain-watch signup link (from faction chat) to view + sign up for that specific event here. Optional — session mode already shows your faction's current chain."}
            </div>
            <div class="grid" style="grid-template-columns:1fr auto;gap:8px;align-items:end;">
              <label style="margin:0;">Paste a link or token
                <input id="tocw-set-signup" value="" autocomplete="off" placeholder="https://${OVERSEER_HOST}/chain/e/…" />
              </label>
              <button id="tocw-signup-clear" ${cfg.signupToken ? "" : "disabled"}>Clear link</button>
            </div>
          </div>
          <p class="tocw-muted" style="margin:10px 0 0;">
            Data: your live chain + leaderboard come straight from api.torn.com with your key (via the userscript
            manager / Torn PDA — never exposed to torn.com's page scripts); schedule &amp; signups go to your Overseer backend.
          </p>
          <div style="margin-top:8px;">
            <button id="tocw-modal-connect">Connect site from Torn key</button>
          </div>
        </div>
      </details>

      <div class="tocw-modal-actions">
        <button id="tocw-modal-save" class="primary">Save</button>
      </div>
      </div>
    `;
  }

  // Attach the settings handlers after the settings body is in the DOM (called from
  // render() when state.settingsOpen). Same logic as the old modal, minus the overlay.
  function wireSettings() {
    // The backend URL + publishable key are fixed (the DEFAULT_* constants); there's no
    // UI to override them, so settings()/saveSettings just use the defaults.
    const collect = () => ({
      tornKey: valueOf("tocw-set-torn-key"),
      sessionToken: valueOf("tocw-set-session"),
    });
    const checked = (id) => Boolean(document.getElementById(id)?.checked);
    const applyAlarmSettings = () => {
      // NB: state.alarm (the master on/off) is owned by the header 🔔 toggle, NOT this
      // form — so saving settings never flips it, and the two can't disagree.
      state.alarmSound = checked("tocw-set-alarm-sound");
      state.alarmVibrate = checked("tocw-set-alarm-vibrate");
      state.alarmFlash = checked("tocw-set-alarm-flash");
      state.alarmNotify = checked("tocw-set-alarm-notify");
      state.wakeLockEnabled = checked("tocw-set-wakelock");
      // Personal PREFS ("" / 0 = inherit the faction default): normalize to a clean
      // stored form (parsed thresholds, valid URL or "", non-negative goal).
      const parsedT = parseThresholds(valueOf("tocw-set-alarm-thresholds"), null);
      state.thresholdsPref = parsedT ? parsedT.join(", ") : "";
      const tone = valueOf("tocw-set-alarm-tone");
      state.alarmTone = ALARM_TONES.includes(tone) ? tone : "beep";
      state.alarmVolume = clampVolume(Number(valueOf("tocw-set-alarm-volume")) / 100);
      state.chainGoalPref = Math.max(0, Math.round(Number(valueOf("tocw-set-goal")) || 0));
      // v0.36.0: the hit list saves itself as you edit it (☆, ✕, Add) — not via this form.
      state.alarmVoice = checked("tocw-set-alarm-voice");
      state.autoFocus = checked("tocw-set-autofocus");
      state.celebrate = checked("tocw-set-celebrate");
      if (document.getElementById("tocw-set-leader")) gmSet(STORE.leaderTools, checked("tocw-set-leader"));
      gmSet(STORE.alarmSound, state.alarmSound);
      gmSet(STORE.alarmVibrate, state.alarmVibrate);
      gmSet(STORE.alarmFlash, state.alarmFlash);
      gmSet(STORE.alarmNotify, state.alarmNotify);
      gmSet(STORE.wakeLock, state.wakeLockEnabled);
      gmSet(STORE.alarmThresholds, state.thresholdsPref);
      gmSet(STORE.alarmTone, state.alarmTone);
      gmSet(STORE.alarmVolume, state.alarmVolume);
      gmSet(STORE.chainGoal, state.chainGoalPref);
      gmSet(STORE.alarmVoice, state.alarmVoice);
      gmSet(STORE.autoFocus, state.autoFocus);
      gmSet(STORE.celebrate, state.celebrate);
      if (state.alarm) primeAudio(); // Save is a user gesture → (re)unlock audio while armed
      updateWakeLock();
    };
    const close = () => {
      state.settingsOpen = false;
      render();
    };
    const details = document.getElementById("tocw-conn-details");
    details?.addEventListener("toggle", () => {
      state.connectionWasOpen = Boolean(details.open);
      // A deliberate collapse should stick, so clear the one-shot "expand it for them".
      if (!details.open) state.settingsExpandConnection = false;
    });
    document.getElementById("tocw-set-back")?.addEventListener("click", close);
    document.getElementById("tocw-hit-url-clear")?.addEventListener("click", () => {
      state.hitUrlPref = "";
      gmSet(STORE.hitUrl, "");
      state.notice = "Old single-target link forgotten.";
      close();
    });
    wireTargetList();
    document.getElementById("tocw-ff-clear")?.addEventListener("click", () => {
      forgetFfKey();
      state.notice = "FF Scouter key cleared.";
      render();
    });
    document.getElementById("tocw-alarm-test")?.addEventListener("click", () => {
      primeAudio();
      // Preview the CURRENT form's tone/volume without needing to save first.
      const prevTone = state.alarmTone;
      const prevVol = state.alarmVolume;
      const tone = valueOf("tocw-set-alarm-tone");
      state.alarmTone = ALARM_TONES.includes(tone) ? tone : "beep";
      state.alarmVolume = clampVolume(Number(valueOf("tocw-set-alarm-volume")) / 100);
      if (checked("tocw-set-alarm-sound")) playAlarmSound("drop");
      if (checked("tocw-set-alarm-vibrate")) {
        try { navigator.vibrate?.([130, 60, 130, 60, 220]); } catch { /* unsupported */ }
      }
      if (checked("tocw-set-alarm-flash")) flashPanel("drop");
      if (checked("tocw-set-alarm-voice")) speak("Ten seconds — hit now");
      state.alarmTone = prevTone;
      state.alarmVolume = prevVol;
    });
    document.getElementById("tocw-modal-save")?.addEventListener("click", () => {
      const prevKey = settings().tornKey;
      const prevSession = settings().sessionToken;
      const ok = saveSettings(collect());
      applyAlarmSettings();
      // v0.32.0: the optional FF Scouter key (GM-only, like the Torn key).
      let nextFf = String(valueOf("tocw-set-ff-key") || "").trim();
      // Never persist PDA's injected key — it is provided fresh on every load.
      if (pdaApiKey() && nextFf === pdaApiKey()) nextFf = "";
      if (nextFf !== savedFfKey()) {
        if (!nextFf) {
          forgetFfKey();
        } else {
          gmSet(STORE.ffKey, nextFf);
          state.war.ff = {};
          state.war.ffIds = "";
          state.war.ffError = null;
          state.targetFf = { map: {}, sig: "", at: 0, error: null };
          // PDA: keep it past this page only once Torn confirms it isn't Full access.
          if (isTornPda()) {
            const typed = nextFf;
            void checkFfKeyAccess(typed).then((verdict) => {
              if (verdict === "full") {
                forgetFfKey();
                state.notice = "That FF Scouter key is a Full-access key, so it wasn't saved. Register a Limited key at ffscouter.com and use that.";
              } else if (verdict === "ok") {
                rememberPdaFfKey(typed);
              } else {
                state.notice = "Couldn't check the FF Scouter key with Torn, so it only lasts until the page changes. Save it again in a moment.";
              }
              render();
            });
          }
        }
      }
      // Compare the key's VALUE, not just its presence: replacing a rejected key with a
      // working one is the main recovery path, and it would otherwise sit out the
      // connect throttle doing nothing.
      const nextKey = settings().tornKey;
      const keyChanged = Boolean(nextKey) && nextKey !== prevKey;
      // A different key is a different identity, so the session minted from the old one is
      // no longer valid for it — drop it and let ensureSessionFromKey mint a fresh one.
      // Unless the member deliberately pasted a session token in this same save, which is
      // an explicit override worth respecting.
      if (keyChanged && settings().sessionToken === prevSession) {
        saveSessionToken("");
        gmSet(STORE.signupIdentity, null);
      }
      if (keyChanged) retryConnectNow();
      // Last-resort manual link entry: bind a pasted signup link/token.
      const pasted = extractSignupToken(valueOf("tocw-set-signup"));
      if (pasted) gmSet(STORE.signupToken, pasted);
      if (ok) {
        state.notice = pasted ? "Signup link saved." : "Settings saved.";
      } else {
        state.error = "Install Tampermonkey or use Torn PDA — your key and session can't be stored securely otherwise, so they were not saved.";
      }
      close();
      if (keyChanged || pasted) void refreshAll(true);
    });
    document.getElementById("tocw-save-faction-config")?.addEventListener("click", async () => {
      // Managers push the CURRENT effective values as the faction-wide defaults, so
      // every member's panel adopts them. Persist personal prefs first so "effective"
      // reflects exactly what's in the form.
      applyAlarmSettings();
      try {
        // The HIT target URL is deliberately NOT pushed — it's per-member.
        const res = await callFunction("chain-watch", {
          action: "save_config",
          drop_thresholds: effThresholds(),
          chain_goal: effGoal() || null,
        });
        state.watch = res;
        state.factionConfig = res?.watch_config ?? state.factionConfig;
        state.notice = "Saved thresholds + goal as faction defaults.";
        close();
      } catch (e) {
        state.error = e.message || "Could not save faction defaults.";
        render();
      }
    });
    document.getElementById("tocw-signup-clear")?.addEventListener("click", () => {
      gmSet(STORE.signupToken, "");
      gmSet(STORE.signupIdentity, null);
      state.signup = null;
      state.notice = "Signup link cleared.";
      close();
    });
    document.getElementById("tocw-modal-connect")?.addEventListener("click", async () => {
      saveSettings(collect());
      retryConnectNow();
      try {
        const token = await connectSiteFromTornKey();
        document.getElementById("tocw-set-session").value = token;
        saveSettings({ ...collect(), sessionToken: token });
        state.notice = "Site connected.";
        close();
      } catch (e) {
        state.error = e.message || "Site connection failed.";
        render();
      }
    });
  }

  function valueOf(id) {
    const el = document.getElementById(id);
    return el && "value" in el ? String(el.value).trim() : "";
  }

  // ---- v0.35.0: the Overseer bar in Torn's sidebar (WO-75) -----------------------------
  // On desktop Torn the panel lives as a green bar ABOVE the sidebar's Information block,
  // styled like Torn's own Reminders / Notes bars. Click it to expand a compact Chain /
  // War / Bank view in the sidebar; the pop-out button opens the full floating panel,
  // whose Dock button (and ✕) put it back. Where there is no sidebar to dock into (Torn
  // PDA, narrow windows, pages without one) nothing changes: the floating panel and the
  // TO launcher work exactly as before.

  // v0.35.2: the Overseer eye on the bar, embedded (Torn's page may refuse images from
  // other sites). 31×40 PNG, shown at 14×18.
  const DOCK_LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAB8AAAAoCAYAAAAG0SEsAAAJ0ElEQVR42r1YfXBdZZn/Pc97bpKbRPJ1P869BUxb2gJJoRRFhRXc3RGz4Pgxilt1rfZDrMjqjFpFx53u+pd1x+nOrFCL1mF2Z4B1HWa6u7alQVzplNmUUkubCm0T2ial5muTNklzc+45v/fxj3sThSlYAX1mzpw5Z955n6/f8wm8Mfo4gBT+DCQAHIDUJkALQGYB3OlaYKEBcmNFiKB67s1lqtWb56gW+MyHkTYAX5z756rPXZWXXsrFr0WqgBcArJx9N4DbF0lw43tQc1MR2vSglabboUdOIjk2CnsKQDeA3ygAXxGCr0dj536n0LobJDi4Sd5iT2ibDWreTBbYF6WBG6TBzmpoRzVr/ymt9ilJj7dAHgCwSAFsqljgj3KFq56+6Rq4p7dpkw25gpkWk/OSi8YkVzYpJl+SBq6WdDKiYXnSFSLTQtmkaPs0a38hNRMA7sEfKYCrwnf9aknPjkjeTAvRpObjaQ1pEjKSkOc05Gqp5xqpp0mRiSuypCFjCZMXNRed19C2S7Pl4O6XSxQgqDLe+GnUm0mRs5IvJ5KnSYH7NMOvBpfx5iDNogYMADao47VBLT/pGvhTaeGI5jmlIWcll5gUo+/JZQZgm/4OiBfXuArPT94tDdatreWyhIlJgX2S4yqt907EV3AED4A1tbWsAmr+/w1awyeklSZF/kxauFtbZx/SFgPw5d/D0MvQrgaYAFd9BHW/+qm01k2Adl5Mj1qC9TolQ4wBwG695Rbc+f73y9Jly+xIby9WrlyJvuMnZPfOnfbzJ3+O2HupUWdfsDSmFfic1NuN3tnn7bz/gc28zQFHWHGBxxwgBEAI3XFKckYJI5MCH5AmwikB+DCT5Y4dO2hmNDMfl2N/9OjR+e9yuey3b9/Oq5curVhCwfvQwH4XclzDaFhy1g792e/5/2UhddN90ugHNR+PSZ6DkuPlGngA/pZ3vov33nsv4zhmOSpzemqaZuarjFkqlTg9Ne17enq4d+9eXrd8uQfAnDq+KFleqAA13iSNHsDbgznz31ZNXG+B/OCYZM20EM1qgWtcAyHg0kWLOTEx4cdGR/2BZw7Ma3ri+Ak+/vjjPHz4sJ+enuaZM2e4b98+zlyY4YMPPshMaysh8J/Vem9SoEk+OioZa4J8H0CFb1Xr2ttR029asJdcPt6rWabVeQB89JFH5rUbGBhgf38/V61axXQ6TQDcsmULzYxjY2McHhpiOYoYxzG/vnEjAfi2oIZ9muOkhkkkob0XtS8ASDkAMMDVANd+E43JiAv9EZfjP7kmAvCd11zD48dP8OCzB0mSExMT7OzsmEM4Ozs65i0xODDox8bGGJdjmhkP/eoQU0FACLhLW3nY5dmneX+fNJQBLDFANQBYBnJe4CbMJ50+wEkQAmDF9ddjyZKrsGjxIqgqtm3bht7eo6irq4OqYmBwEDt37kR/fz9WfXyV9R7pRZAKMDoyikWLF2HhlVcCBvSJx3KvuAzglZVUkgsAHxjwtwsl+BYF/j9sRn9jHnskgQF2TWcnACCVqqSenp4eqKolSSzee0xOTsqdd95p6XTaSqUSZkozGBoawunTA1ix4no0tbYCL74o38eM/RIRCqZCgb8CbutZ47e1ATgUwf53GQLp0Fr7gNbjrVUkpFwFlyqK0dFRcc7Bey8ilUgRERMRRFGEurpaZDIZDA0NYeUNK+CcQ+nCBQhgf41afA2N+CzS1omUxMAvmoEjWgKOnTU+VDYvH5Q0lmkKi+EgAF54/nmQlJ79PTh16pStX78eABDHMWpSKThVpFIBvPf42F0fQ3t7O9rb2yVVU4Mzg4M4fXoABuAOS+HtCLBcamTavAwZt50HjsEAqQOu2ID0TKwFK7tisqUKuMVvbeepU6d54MABmpkfHR3lunXr2NLSMg86AOzq6uK5c+d49uxZXpiepplx6/0PEIBvcSmekSwnJJ9MaGifkfT/NwIZAwRWSbGyEqmeCQ39lIblg5plgws8AP7Lli2cnJxkkiR87rnn+MjDD7O7u5ubN2/m2jVruWvXTiZJQjNjf38/R0ZGWJqZ4VULF3oI/KddA00KPK658pDk/BIEu6pRpgAQaKXn+doebbWyhlFZQn5FGwkVZltauX//fpoZd+9+nHv27OHk5OR8iA0PDzNJEp/EiY+iiI899hj/pquLcxnujOR4QfKkhuVHpNkAfKKaWwMA0GqiyX9I6sZLGvKwZOInXYahCwjAL+/o4Obvfpfd3d0cHx+nkZwtzbK/r4+9vb0cHh5mb28v4zjm5+6+u+IOJ36jNvJJzfAhbYnHNe9vlVQfgPSctV/WuQTAxu3abIsRRFlxvE1qGWpFgObGRq5bu5YHnz04pzWfeeaZin+3buWPfvgj3nrzzVXG6r8kjfyA1LFFlOe0EN0vTQbgrleWVQCQnwDuNiC4TlK//LE2W7sE0bOa4fOSYafWzNfwK4oLuGb1av79Pfewq6uL9274PDuuvnq+rre5wG+XJpoU+Y96Gfe6tui4ZK0J8u+v1VBo1ReF6xD0P+HabFLz8Yzk+ZLmuUEb2Vhxw0WfWlGucY08oTmaFDgpeSZaKO/UVrsW7mkA9faKVuqVPZUGgE+Ajg2Sfurb2tT8KGb9StRoswgGjDAzPO2IF5BgF0v4qNbjHQjwlJXxD2hEh1ecB9EA5RSQugPjvf9n5b9ywOjLmohX6+Oqdrl9ndTzpGbLY5JLBlyeh1yepgWaFjiseV4Jx1HJ0bTIo5rlAc0y0ZAlyccmBf9BqR0C0B5cxM94lakiWVEpeXu228y3ThhTbXB03rDPIpwQYhgeF6xSfEowlM1jqSnqRTAOb3Xi7BsyZTss+kQAnEoqYXXJw4NsAgIBsBypPYc0Z1MalvdJGyclS5OQB6SNl8PxsGSYSJ6UkIMuz0gL0W5pMwBfD+aahtdBWo3Hy9eibmxC88lLmotnNWTJFflokGFGlDtcG89ryCkN+bRmo19rzpZA/6vaq72hwdFpZQZe1aV19j9BpnxBixx2Re5yWS6VgKc1x0jynJV8/N/a5pchGASQqwr+msPiH5ok+W4gSIBHD/v43xabpurNkiYzhCYwACMqAMRqodZnMY4hWRMAI3IJyL4k/1fjs3mVpE+aFrxpId6nWS5DwJOa56wrlLs1Yw3Ad/QN+PkPTay3b5UmMy2W90uGKxBwyBXiUVe0GyU4BKD2J5WQelMXBLitWv0WQP61X3PWp7noOgQ0tyD+Z2lKALzj1eL5TdlQWOXixk9J+vhJydpfoqZ0RDKWgWz+U5j71cz/nm9II/9O0slHpa4PQIO9jiXA6zK/AGiF+15OnAF4n/wJzX2xPY4AyAPYIpe227ko/RY9dje3m5kDTAAAAABJRU5ErkJggg==";
  const DOCK_BOOT_WAIT_MS = 4000; // how long to wait for Torn's React sidebar before floating
  const dockBootAt = Date.now();
  let dockLastMountTry = 0;
  let dockFloatShown = false;

  function dockTextOf(el) {
    return (el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  // The sidebar block that holds "Information" — found by its heading text and by its
  // sibling sections (Areas / Notes / Reminders …), never by Torn's hashed class names.
  // The block is the child of the lowest ancestor that holds both headings.
  function findSidebarAnchor() {
    try {
      const root = document.getElementById("sidebarroot") || document.getElementById("sidebar");
      if (!root) return null;
      const heads = Array.from(root.querySelectorAll("h2, h3, a, span, div, p"))
        .filter((el) => el.childElementCount <= 3 && dockTextOf(el).length <= 20);
      const info = heads.find((el) => dockTextOf(el) === "Information");
      if (!info) return null;
      const other = heads.find((el) => /^(Areas|Notes|Reminders|Lists|NPCs)\b/.test(dockTextOf(el)) && !el.contains(info) && !info.contains(el));
      if (!other) return null;
      let block = info;
      while (block.parentElement && !block.parentElement.contains(other)) block = block.parentElement;
      if (!block.parentElement || block === root || !root.contains(block)) return null;
      const rect = block.getBoundingClientRect();
      const css = getComputedStyle(block);
      if (css.display === "none" || css.visibility === "hidden") return null;
      if (rect.width < 140 || rect.width > 320 || rect.left < 0) return null;
      return block;
    } catch {
      return null;
    }
  }

  function dockMounted() {
    const dock = document.getElementById("tocw-dock");
    return Boolean(dock && dock.isConnected);
  }

  // Put the bar above Information (again, if Torn's React re-render dropped it).
  function ensureDock() {
    if (typeof document === "undefined") return false;
    const existing = document.getElementById("tocw-dock");
    if (existing && existing.isConnected && existing.nextElementSibling && dockTextOf(existing.nextElementSibling).startsWith("Information")) return true;
    const anchor = findSidebarAnchor();
    if (!anchor) {
      if (existing && !existing.isConnected) existing.remove();
      return Boolean(existing && existing.isConnected);
    }
    const dock = existing || document.createElement("div");
    if (!existing) {
      dock.id = "tocw-dock";
      dock.addEventListener("click", onDockClick);
      dock.addEventListener("input", onDockInput);
      dock.addEventListener("change", onDockInput);
    }
    const gap = getComputedStyle(anchor).marginBottom;
    dock.style.marginBottom = gap && gap !== "0px" ? gap : "4px";
    anchor.parentElement.insertBefore(dock, anchor);
    return true;
  }

  // Docked = the full panel is put away and the sidebar bar is the panel.
  function dockActive() {
    return state.dock.mode === "sidebar" && dockMounted();
  }

  // While Torn's sidebar is still rendering, don't flash the floating panel at someone
  // whose panel lives in the sidebar.
  function dockPending() {
    // Only where Torn has a sidebar container to render into — pages without one (the
    // attack page, PDA) show the floating panel straight away.
    return state.dock.mode === "sidebar" && !dockMounted() && Date.now() - dockBootAt < DOCK_BOOT_WAIT_MS
      && typeof document !== "undefined" && Boolean(document.getElementById("sidebarroot"))
      && (typeof window === "undefined" || window.innerWidth > 1000);
  }

  function setDockMode(mode, extra = {}) {
    state.dock.mode = mode === "float" ? "float" : "sidebar";
    gmSet(STORE.dockMode, state.dock.mode);
    if (typeof extra.open === "boolean") {
      state.dock.open = extra.open;
      gmSet(STORE.dockOpen, extra.open);
    }
    if (state.dock.mode === "float") {
      state.hidden = false;
      state.collapsed = false;
      gmSet(STORE.hidden, false);
      gmSet(STORE.collapsed, false);
    }
  }

  function popOut(tab) {
    setDockMode("float");
    if (tab) {
      state.settingsOpen = false;
      state.focus = false;
      setTab(tab); // renders
      return;
    }
    render();
  }

  function dockBack(open = true) {
    state.settingsOpen = false;
    setDockMode("sidebar", { open });
    render();
  }

  function dockChip(remaining) {
    const chain = state.chain;
    if (chain?.active) return { text: `${chain.current} · ${duration(remaining)}`, cls: remaining <= 60 ? "bad" : remaining <= 120 ? "warn" : "" };
    const war = warAlert();
    if (war) return { text: "WAR !", cls: "bad" };
    const alert = hasBank() ? bankAlert(state.bank) : null;
    const mine = hasBank() ? state.bank.status?.open : null;
    if (mine && mine.status === "open") return { text: "waiting", cls: "warn" };
    if (alert && alert.count > 0) return { text: `${alert.count} bank`, cls: alert.fresh > 0 ? "warn" : "" };
    if (alert && alert.paid) return { text: "paid ✓", cls: "ok" };
    if (warRoomOpen()) return { text: "war", cls: "" };
    return null;
  }

  function dockHitButton(remaining) {
    const urgent = Boolean(state.chain?.active) && remaining > 0 && remaining <= 60;
    const cls = `tocw-d-hit${urgent ? " urgent" : ""}`;
    if (state.targetIds.length > 0) return `<button type="button" class="${cls}" data-d="hit-next">${urgent ? "HIT NOW" : "Hit next"}</button>`;
    const url = effHitUrl();
    if (url) return `<a class="${cls}" href="${escapeHtml(url)}" target="_self" rel="noreferrer noopener">${urgent ? "HIT NOW" : "Go hit"}</a>`;
    return `<button type="button" class="tocw-d-btn" data-d="settings">Set targets</button>`;
  }

  function renderDockChain(remaining) {
    const chain = state.chain;
    const live = Boolean(chain?.active);
    const event = state.watch?.event || state.signup?.event || null;
    const rows = [];
    if (live) {
      const nb = nextBonus(chain.current);
      const pct = nb ? Math.max(0, Math.min(100, (chain.current / nb.target) * 100)) : 100;
      rows.push(`<div class="tocw-d-row"><span class="tocw-d-muted">Drop timer</span><span id="tocw-d-timer" class="tocw-d-timer ${timerUrgencyClass(remaining)}">${duration(remaining)}</span></div>`);
      rows.push(`<div class="tocw-d-row"><span>Hits</span><strong>${chain.current}${nb ? ` / ${nb.target}` : ""}</strong></div>`);
      rows.push(`<div class="tocw-d-bar-track"><div style="width:${pct.toFixed(1)}%"></div></div>`);
      if (nb) rows.push(`<div class="tocw-d-bonus">Bonus in ${nb.toGo} hit${nb.toGo === 1 ? "" : "s"}</div>`);
    } else if (event) {
      rows.push(`<div class="tocw-d-row"><span class="tocw-d-muted">${escapeHtml(event.title || "Chain")}</span></div>`);
      rows.push(`<div class="tocw-d-row"><span>Starts in</span><strong>${duration(countdownTo(event.starts_at))}</strong></div>`);
    } else {
      rows.push(`<div class="tocw-d-muted">No chain running or scheduled.</div>`);
    }
    const { current } = currentAndNextShift();
    const me = viewerId();
    const now = Date.now();
    const mine = me == null ? null : allShifts().find((s) => Number(s.main?.id) === me && new Date(s.end).getTime() > now);
    const watch = [];
    if (current && current.watcher_name) {
      const on = statusIsOffline(current.watcher_online_status) ? "off" : "on";
      watch.push(`<div><span class="tocw-d-muted">On watch:</span> ${profileLink(current.watcher_id, current.watcher_name)} <span class="tocw-d-dot ${on}" aria-hidden="true"></span></div>`);
    }
    if (mine) watch.push(`<div><span class="tocw-d-muted">Your shift:</span> ${escapeHtml(localTime(mine.start))}–${escapeHtml(localTime(mine.end))}</div>`);
    return `${rows.join("")}
      ${watch.length ? `<div class="tocw-d-watch">${watch.join("")}</div>` : ""}
      <div class="tocw-d-actions">
        ${dockHitButton(remaining)}
        <button type="button" class="tocw-d-btn${state.alarm ? " on" : ""}" data-d="alarm" aria-pressed="${state.alarm}" title="${state.alarm ? "Watcher alarms on — click to mute" : "Turn on watcher alarms"}">${state.alarm ? "Alarm on" : "Alarm off"}</button>
      </div>`;
  }

  function renderDockWar() {
    const sc = state.war.score;
    const war = warAlert();
    let line = "The War Room is open.";
    if (sc && sc.us && sc.them) line = `${escapeHtml(warFormatPoints(sc.us.score))} – ${escapeHtml(warFormatPoints(sc.them.score))} vs ${escapeHtml(sc.them.name || "them")}`;
    return `<div class="tocw-d-row"><span>${line}</span></div>
      ${war ? `<div class="tocw-d-alert">${escapeHtml(war)}</div>` : ""}
      <button type="button" class="tocw-d-btn wide" data-d="open-war">Open the War Room ↗</button>`;
  }

  // v0.35.1: the Bank tab lives in the sidebar too — the same request / cancel / claim /
  // give / unclaim as the full panel, laid out for the bar's width.
  function dockBankerLine(b) {
    if (!b) return "";
    if (Array.isArray(b.online) && b.online.length > 0) {
      const names = b.online.map((x) => `${escapeHtml(x.name)}${x.idle ? " (idle)" : ""}`).join(", ");
      return `<div class="tocw-d-bankers"><span class="tocw-d-dot on" aria-hidden="true"></span><span>Bankers on: ${names}${b.moreOnline > 0 ? ` +${b.moreOnline}` : ""}</span></div>`;
    }
    if (b.lastOn) {
      const ago = agoText(new Date(Number(b.lastOn.lastActionTs) * 1000).toISOString());
      return `<div class="tocw-d-bankers"><span class="tocw-d-dot" aria-hidden="true"></span><span>No banker on · ${escapeHtml(b.lastOn.name)} was ${escapeHtml(ago)}</span></div>`;
    }
    return "";
  }

  function dockBankForm(B) {
    return `<div class="tocw-d-sec">Request money</div>
      <label class="tocw-d-muted" for="tocw-d-bank-amount">Amount</label>
      <input id="tocw-d-bank-amount" class="tocw-d-input" value="${escapeHtml(B.amount)}" placeholder="25m or 25,000,000" autocomplete="off" />
      <div class="tocw-d-quick">
        <button type="button" class="tocw-d-btn" data-d="bank-quick:10m">10m</button>
        <button type="button" class="tocw-d-btn" data-d="bank-quick:50m">50m</button>
        <button type="button" class="tocw-d-btn" data-d="bank-quick:all">All</button>
      </div>
      <label class="tocw-d-check"><input type="checkbox" id="tocw-d-bank-online" ${B.online ? "checked" : ""} /> Only while I'm online</label>
      <label class="tocw-d-muted" for="tocw-d-bank-note">Note for the bankers</label>
      <textarea id="tocw-d-bank-note" class="tocw-d-input" rows="2" maxlength="${BANK_NOTE_MAX}" placeholder="Optional — what it's for">${escapeHtml(B.note)}</textarea>
      <button type="button" class="tocw-d-primary" data-d="bank-request" ${B.busy ? "disabled" : ""}>${B.busy ? "Sending…" : "Request"}</button>`;
  }

  function renderDockBank() {
    const B = state.bank;
    const st = B.status;
    const msgs = `${B.error ? `<div class="tocw-d-alert bad">${escapeHtml(B.error)}</div>` : ""}${B.notice ? `<div class="tocw-d-alert">${escapeHtml(B.notice)}</div>` : ""}`;
    if (!st) {
      if (!B.loading && !B.error && IS_BROWSER) setTimeout(() => void loadBank(false), 0);
      return `${msgs}<div class="tocw-d-muted">${B.loading ? "Loading…" : "—"}</div>`;
    }
    if (!st.enabled) return `${msgs}<div class="tocw-d-muted">Your faction hasn't turned on banking through the Overseer Discord bot yet.</div>`;
    const q = B.queue && B.queue.canView ? B.queue : null;
    const parts = [msgs];
    parts.push(`<div class="tocw-d-row"><span class="tocw-d-muted">Vault balance</span><strong>${st.balance == null ? "—" : money(st.balance)}</strong></div>`);
    const open = st.open;
    if (open) {
      const waiting = open.status === "open";
      parts.push(`<div class="tocw-d-sec">Your request</div>
        <div class="tocw-d-req ${waiting ? "wait" : "ok"}">
          <div class="tocw-d-row"><strong class="tocw-d-amt">${money(open.amount)}</strong><span class="tocw-d-tag ${waiting ? "wait" : "ok"}">${escapeHtml((BANK_STATUS[open.status] || open.status).toUpperCase())}</span></div>
          <div>${waiting ? `Bankers pinged on Discord · ${escapeHtml(agoText(open.createdAt))}` : `${escapeHtml(open.claimedBy || "A banker")} is sending it — it lands in your Torn events.`}</div>
          ${open.mustBeOnline ? `<div>Only while you're online</div>` : ""}
          ${open.note ? `<div class="tocw-d-note"><span class="tocw-d-muted">Note:</span> ${escapeHtml(open.note)}</div>` : ""}
          ${waiting ? `<button type="button" class="tocw-d-btn" data-d="bank-cancel" ${B.busy ? "disabled" : ""}>Cancel request</button>` : ""}
        </div>`);
      parts.push(dockBankerLine(st.bankers));
    } else {
      parts.push(dockBankerLine(st.bankers));
      // Bankers see the queue first; their own request is one button away.
      if (q && q.banker && !B.dockForm) {
        parts.push(`<button type="button" class="tocw-d-btn wide" data-d="bank-form">Request money for yourself</button>`);
      } else {
        parts.push(dockBankForm(B));
      }
    }
    if (q) {
      const rows = Array.isArray(q.requests) ? q.requests : [];
      const list = rows.length === 0
        ? `<div class="tocw-d-muted">No open requests.</div>`
        : rows.map((r) => {
          const short = r.balance_at_request != null && r.balance_at_request < r.owed;
          const hold = r.must_be_online && r.online === false;
          const give = r.claimed_by_me && r.give_url;
          const unclaim = r.claimed_by_me && r.status === "claimed" && q.banker;
          const action = give
            ? `<div class="tocw-d-give"><a class="tocw-d-primary" href="${escapeHtml(r.give_url)}">Give ${money(r.owed)} ↗</a>${unclaim ? `<button type="button" class="tocw-d-btn" data-d="bank-unclaim:${r.id}" ${B.busy ? "disabled" : ""}>Unclaim</button>` : ""}</div>`
            : r.status === "open"
              ? (q.banker ? `<button type="button" class="tocw-d-primary" data-d="bank-claim:${r.id}" ${B.busy ? "disabled" : ""}>Claim</button>` : "")
              : `<div class="tocw-d-muted">Claimed by ${escapeHtml(r.claimed_by_name || "a banker")}</div>`;
          return `<div class="tocw-d-qrow${r.claimed_by_me ? " mine" : ""}">
            <div class="tocw-d-row"><span class="tocw-d-who"><span class="tocw-d-dot ${r.online ? "on" : ""}" aria-hidden="true"></span>${profileLink(r.player_id, r.player_name)}</span><strong>${money(r.owed)}</strong></div>
            <div class="tocw-d-small">${r.claimed_by_me ? "you claimed · " : ""}${escapeHtml(agoText(r.created_at))} · ${r.source === "site" ? "Overseer" : "Discord"}${r.must_be_online ? " · only while online" : ""}</div>
            ${r.note ? `<div class="tocw-d-small tocw-d-note">“${escapeHtml(r.note)}”</div>` : ""}
            ${short ? `<div class="tocw-d-small bad">Vault had ${money(r.balance_at_request)} when asked — short</div>` : hold ? `<div class="tocw-d-small warn">Offline now — hold off</div>` : ""}
            ${action}
          </div>`;
        }).join("");
      parts.push(`<div class="tocw-d-sep"></div>
        <div class="tocw-d-row"><span class="tocw-d-sec">To fill</span>${rows.length ? `<span class="tocw-d-tag wait">${rows.length}</span>` : ""}</div>
        ${list}
        ${q.banker ? "" : `<div class="tocw-d-small tocw-d-muted">${q.linked ? "View only — claiming needs the banker role on Discord." : "View only — link your Discord (/verify) to claim."}</div>`}`);
    }
    const history = Array.isArray(st.history) ? st.history.filter((h) => !open || h.id !== open.id).slice(0, 2) : [];
    if (history.length) {
      parts.push(`<div class="tocw-d-sep"></div><div class="tocw-d-sec">Recent</div>
        ${history.map((h) => `<div class="tocw-d-row tocw-d-small"><span>${money(h.paid_amount && h.paid_amount > 0 ? h.paid_amount : h.amount)}</span><span class="${h.status === "fulfilled" ? "tocw-d-paid" : "tocw-d-muted"}">${escapeHtml(BANK_STATUS[h.status] || h.status)} · ${escapeHtml(agoText(h.created_at))}</span></div>`).join("")}`);
    }
    return parts.join("");
  }

  // Typing in the bar's bank form: keep the values in state (the bar is rebuilt on
  // every render, like the panel).
  function onDockInput(e) {
    const t = e.target;
    if (!t || !t.id) return;
    if (t.id === "tocw-d-bank-amount") state.bank.amount = t.value;
    else if (t.id === "tocw-d-bank-note") state.bank.note = t.value;
    else if (t.id === "tocw-d-bank-online") state.bank.online = Boolean(t.checked);
  }

  function renderDock(opts = {}) {
    const dock = document.getElementById("tocw-dock");
    if (!dock) return;
    // A poll must not wipe what's being typed in the bar's bank form.
    const active = document.activeElement;
    const typing = active && dock.contains(active) && /^(INPUT|TEXTAREA)$/.test(active.tagName) ? active : null;
    if (typing && opts.background) return;
    const focusId = typing ? typing.id : null;
    let selStart = null;
    let selEnd = null;
    if (typing) {
      try { selStart = typing.selectionStart; selEnd = typing.selectionEnd; } catch { /* no caret */ }
    }
    const docked = state.dock.mode === "sidebar";
    const open = docked && state.dock.open;
    const live = Boolean(state.chain?.active);
    const remaining = live ? chainRemaining() : 0;
    const chip = docked ? dockChip(remaining) : { text: "popped out", cls: "" };
    const tabs = availableTabs();
    const tab = activeTab();
    const popLabel = docked ? "Pop out the full panel" : "Dock back in the sidebar";
    let body = "";
    if (open) {
      const tabRow = tabs.length > 1
        ? `<div class="tocw-d-tabs" role="tablist" style="grid-template-columns:repeat(${tabs.length},minmax(0,1fr));">${tabs.map((t) => `<button type="button" role="tab" aria-selected="${t === tab}" class="${t === tab ? "on" : ""}" data-d="tab:${t}">${TAB_LABELS[t]}</button>`).join("")}</div>`
        : "";
      const inner = tab === "war" ? renderDockWar() : tab === "bank" ? renderDockBank() : renderDockChain(remaining);
      body = `<div class="tocw-d-body">${tabRow}${needsKey() ? `<div class="tocw-d-alert">Add your Torn key to start. <button type="button" class="tocw-d-link" data-d="settings">Settings</button></div>` : inner}</div>`;
    }
    dock.innerHTML = `
      <div class="tocw-d-bar">
        <button type="button" class="tocw-d-toggle" data-d="toggle" aria-expanded="${open}" title="${docked ? (open ? "Collapse Overseer" : "Expand Overseer") : "Dock Overseer back here"}">
          <img class="tocw-d-logo" src="${DOCK_LOGO}" alt="" width="14" height="18" />
          <span class="tocw-d-name">Overseer</span>
          ${chip ? `<span id="tocw-d-chip" class="tocw-d-chip ${chip.cls}">${escapeHtml(chip.text)}</span>` : `<span id="tocw-d-chip" class="tocw-d-chip" hidden></span>`}
          <span class="tocw-d-arrow" aria-hidden="true">${docked ? (open ? "▾" : "▸") : "↗"}</span>
        </button>
        <button type="button" class="tocw-d-pop" data-d="pop" aria-label="${popLabel}" title="${popLabel}">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${docked
            ? `<path d="M9 2h5v5"></path><path d="M14 2L7.5 8.5"></path><path d="M12 9.5V13a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.5"></path>`
            : `<path d="M7 14H2V9"></path><path d="M2 14l6.5-6.5"></path><path d="M4 6.5V3a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H9.5"></path>`}</svg>
        </button>
      </div>
      ${body}`;
    if (focusId) {
      const again = document.getElementById(focusId);
      if (again) {
        again.focus();
        if (selStart != null) {
          try { again.setSelectionRange(selStart, selEnd); } catch { /* no caret */ }
        }
      }
    }
  }

  function onDockClick(e) {
    const el = e.target.closest("[data-d]");
    if (!el) return;
    const act = el.getAttribute("data-d");
    if (act === "toggle") {
      if (state.dock.mode !== "sidebar") return dockBack(true);
      state.dock.open = !state.dock.open;
      gmSet(STORE.dockOpen, state.dock.open);
      if (state.dock.open && activeTab() === "bank") void loadBank(false);
      render();
    } else if (act === "pop") {
      if (state.dock.mode === "sidebar") popOut();
      else dockBack(true);
    } else if (act.startsWith("tab:")) {
      setTab(act.slice(4));
    } else if (act === "hit-next") {
      hitNextTarget();
    } else if (act === "alarm") {
      state.alarm = !state.alarm;
      gmSet(STORE.alarm, state.alarm);
      if (state.alarm) {
        primeAudio();
        if (state.alarmSound) beep(1);
      }
      render();
    } else if (act === "settings") {
      setDockMode("float");
      state.settingsOpen = true;
      render();
    } else if (act.startsWith("bank-quick:")) {
      state.bank.amount = act.slice(11);
      render();
    } else if (act === "bank-request") {
      void bankRequest();
    } else if (act === "bank-cancel") {
      void bankCancel();
    } else if (act === "bank-form") {
      state.bank.dockForm = true;
      render();
    } else if (act.startsWith("bank-claim:")) {
      void bankClaim(Number(act.slice(11)));
    } else if (act.startsWith("bank-unclaim:")) {
      void bankUnclaim(Number(act.slice(13)));
    } else if (act === "open-war") {
      popOut("war");
    } else if (act === "open-bank") {
      popOut("bank");
    }
  }

  // The 1s tick: keep the bar's countdown moving and re-mount it if Torn's sidebar was
  // re-rendered underneath it (a few React updates do that).
  function tickDock() {
    if (state.dock.mode === "sidebar" || dockMounted() || dockPending()) {
      if (!dockMounted()) {
        if (Date.now() - dockLastMountTry > 1500) {
          dockLastMountTry = Date.now();
          if (ensureDock()) render({ background: true });
        }
        // No sidebar turned up (Torn PDA, a narrow window): show the floating panel now
        // rather than at the next poll.
        if (!dockPending() && !dockFloatShown) {
          dockFloatShown = true;
          render({ background: true });
        }
        return;
      }
    }
    if (!dockMounted() || !state.chain?.active || state.dock.mode !== "sidebar") return;
    const remaining = chainRemaining();
    const chip = document.getElementById("tocw-d-chip");
    if (chip) {
      chip.textContent = `${state.chain.current} · ${duration(remaining)}`;
      chip.className = `tocw-d-chip${remaining <= 60 ? " bad" : remaining <= 120 ? " warn" : ""}`;
      chip.hidden = false;
    }
    const t = document.getElementById("tocw-d-timer");
    if (t) {
      t.textContent = duration(remaining);
      t.className = `tocw-d-timer ${timerUrgencyClass(remaining)}`;
    }
  }

  function createLauncher() {
    if (document.getElementById("tocw-launcher")) return;
    const launcher = document.createElement("button");
    launcher.id = "tocw-launcher";
    launcher.type = "button";
    launcher.textContent = "TO";
    launcher.title = "Open Torn Overseer (drag to move)";
    launcher.style.cssText = [
      "position:fixed",
      "left:58px",
      "bottom:76px",
      "z-index:2147483647",
      `width:${LAUNCHER_W}px`,
      `height:${LAUNCHER_H}px`,
      "border-radius:9px",
      "border:2px solid #ff6870",
      "background:#ff3b45",
      "color:#fff",
      "font:bold 15px Arial,sans-serif",
      "box-shadow:0 8px 22px rgba(0,0,0,.45)",
      "cursor:pointer",
      "touch-action:none",
    ].join(";");
    applyLauncherPosition(launcher);
    launcher.addEventListener("click", () => {
      // A drag ends in a click too — swallow that one so moving the button
      // doesn't also open the panel.
      if (launcher.dataset.dragged === "1") {
        launcher.dataset.dragged = "";
        return;
      }
      state.hidden = false;
      state.collapsed = false;
      gmSet(STORE.hidden, false);
      gmSet(STORE.collapsed, false);
      // A badge means banking wants you: open straight onto the Bank tab.
      const alert = hasBank() ? bankAlert(state.bank) : null;
      if (warAlert() && warRoomOpen()) {
        state.settingsOpen = false;
        state.focus = false;
        state.tab = "war";
        gmSet(STORE.tab, "war");
        state.war.loadedAt = 0;
      } else if (alert && (alert.count > 0 || alert.paid)) {
        state.settingsOpen = false;
        state.focus = false;
        state.tab = "bank";
        gmSet(STORE.tab, "bank");
      }
      createShell();
      render();
      const box = document.getElementById("tocw");
      if (box) box.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    bindLauncherDrag(launcher);
    document.body.appendChild(launcher);
    updateLauncher();
  }

  // Make the "TO" launcher draggable (persisted), while a plain tap still opens the
  // panel. A small movement threshold tells a drag from a tap so it never misfires.
  function bindLauncherDrag(launcher) {
    launcher.addEventListener("pointerdown", (event) => {
      if (event.button != null && event.button !== 0) return;
      const rect = launcher.getBoundingClientRect();
      const offsetX = event.clientX - rect.left;
      const offsetY = event.clientY - rect.top;
      const startX = event.clientX;
      const startY = event.clientY;
      let moved = false;
      launcher.dataset.dragged = "";
      launcher.setPointerCapture?.(event.pointerId);

      const move = (moveEvent) => {
        if (!moved && Math.abs(moveEvent.clientX - startX) < 4 && Math.abs(moveEvent.clientY - startY) < 4) return;
        moved = true;
        // Switch to top/left anchoring the moment a drag begins.
        launcher.style.right = "auto";
        launcher.style.bottom = "auto";
        const next = clampPosition(
          moveEvent.clientX - offsetX,
          moveEvent.clientY - offsetY,
          launcher.offsetWidth || LAUNCHER_W,
          launcher.offsetHeight || LAUNCHER_H,
        );
        launcher.style.left = `${next.left}px`;
        launcher.style.top = `${next.top}px`;
      };
      const up = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", up);
        if (moved) {
          launcher.dataset.dragged = "1";
          saveLauncherPosition(launcher);
        }
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up, { once: true });
      window.addEventListener("pointercancel", up, { once: true });
    });
  }

  // ---- v0.39.0 (WO-259): Command bar and Compose tools (leadership only) ---------------
  // The browser extension's own code, built in below; this hands it the script's network
  // calls and private storage. It steps aside where the extension is installed.

  // >>> Overseer pages: built from torn-overseer-v2 clients/extension (npm run build:script). Do not edit by hand.
var OverseerPages = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/script/pages.ts
  var pages_exports = {};
  __export(pages_exports, {
    extensionHere: () => extensionHere,
    pageCache: () => pageCache,
    start: () => start
  });

  // ../../web/src/features/faction/templates/messageTemplatesModel.ts
  var TEMPLATE_SUBJECT_MAX = 50;
  var TEMPLATE_BODY_MAX = 4e3;
  var OWN_GROUP = "Your templates";
  var builtIn = (id, group, name, when, subject, shortSubject, body, format = "text") => ({ id, group, name, when, subject, shortSubject, body, own: false, edited: false, format, made: null });
  var box = (inner) => `<div style="margin:6px 0;padding:12px 16px;border:1px solid #7a2328;border-radius:8px;background-color:#141114;color:#c3c9d3;">
  ${inner}
</div>`;
  var step = (n, title, text) => box(`<a href="PASTE-LINK-${n}" style="color:#8fb8ff;"><b>${n}. ${title}</b></a><br>${text}`);
  var ONBOARDING_CARD = [
    box('<b style="color:#ffffff;">Welcome to {faction}, {name}!</b><br>Your first 72 hours: three things. Everything else can wait.'),
    step(1, "Set up your Yata account", "Click for the guide"),
    step(2, "Join our Discord and verify", "Click for the invite"),
    step(3, "Learn how our OCs work", "Click for the guide")
  ].join("\n");
  var BUILT_IN_TEMPLATES = [
    builtIn(
      "checkin",
      "Warnings",
      "Friendly check-in",
      "First message about a flag",
      "Checking in from {faction}",
      "Checking in",
      "Hey {name}, it’s {sender} from {faction}. We noticed you’ve been a bit quiet lately:\n{flags}\n\nNo trouble — just making sure everything’s OK. If something’s going on or you need a hand with anything, message me or any officer. Hope to see you around!\n\n— {sender}"
    ),
    builtIn(
      "formal",
      "Warnings",
      "Formal warning",
      "After a check-in",
      "{faction}: activity reminder",
      "Activity reminder",
      "Hi {name}, this is a reminder about what {faction} expects from every member:\n{rules}\n\nRight now you’re short on:\n{flags}\n\nPlease get back on track over the next few days. If you need help or something is stopping you, reach out to me or any officer — we’re happy to help.\n\n— {sender}"
    ),
    builtIn(
      "final",
      "Warnings",
      "Final warning",
      "After a formal warning",
      "{faction}: final activity warning",
      "Final activity warning",
      "Hi {name}, we’ve reached out before about meeting {faction}’s requirements:\n{rules}\n\nYou’re still short on:\n{flags}\n\nIf this doesn’t improve, we may have to remove you from the faction. If something is going on, please message me or any officer as soon as you can — we’d much rather help than lose you.\n\n— {sender}"
    ),
    builtIn(
      "welcome",
      "New members",
      "Recruit welcome",
      "When someone joins",
      "Welcome to {faction}!",
      "Welcome!",
      "Hey {name}, welcome to {faction}!\n\nWhile you are a Recruit, do each of these:\n{recruit steps}\n\nYour progress is tracked on the faction dashboard under Overview → Onboarding. Any questions, ask an officer — good hunting!"
    ),
    builtIn(
      "onboarding",
      "New members",
      "New member onboarding",
      "First steps, with pictures and links",
      "Welcome to {faction}!",
      "Welcome!",
      ONBOARDING_CARD,
      "html"
    ),
    builtIn(
      "congrats",
      "New members",
      "Promotion congrats",
      "When they are ready to promote",
      "Congrats on your promotion",
      "Congrats on your promotion",
      "Congrats {name}, you have earned your promotion in {faction}!"
    ),
    builtIn(
      "signin",
      "Required Integrations",
      "Sign in to Overseer",
      "When Overseer is not set up yet",
      "Sign in to Overseer",
      "Sign in to Overseer",
      "Our faction is on Overseer. It shows where you stand this week, War Room targets, your OC and chain sign-ups. Sign in with a Limited key (never a Full key) at https://tornoverseer.com. Takes about a minute."
    )
  ];
  var BUILT_IN_BY_ID = new Map(BUILT_IN_TEMPLATES.map((t) => [t.id, t]));
  function isOwnTemplateId(id) {
    return typeof id === "string" && /^own_[a-z0-9]{6,32}$/.test(id);
  }
  var formatOf = (v) => v === "html" ? "html" : "text";
  var madeOf = (s) => ({
    createdBy: s.created_by_name?.trim() || null,
    createdAt: s.created_at ?? null,
    updatedBy: s.updated_by_name?.trim() || null,
    updatedAt: s.updated_at ?? null
  });
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function templateStamp(iso) {
    const d = new Date(iso ?? "");
    if (Number.isNaN(d.getTime())) return "";
    return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${d.toISOString().slice(11, 16)} TCT`;
  }
  function templateMadeBy(t) {
    if (!t.made) return null;
    const m = t.made;
    const created = t.own && m.createdBy != null;
    return { who: (created ? m.createdBy : m.updatedBy) ?? "Leadership", at: templateStamp(created ? m.createdAt : m.updatedAt) };
  }
  function mergeTemplates(saved) {
    const byId = new Map(saved.map((s) => [s.id, s]));
    const out = BUILT_IN_TEMPLATES.map((t) => {
      const s = byId.get(t.id);
      if (!s) return t;
      const format = formatOf(s.format);
      const edited = s.subject !== t.subject || s.body !== t.body || format !== t.format;
      return { ...t, subject: s.subject, body: s.body, format, edited, made: edited ? madeOf(s) : null };
    });
    const own = saved.filter((s) => isOwnTemplateId(s.id)).map((s) => ({
      id: s.id,
      name: s.name?.trim() || "Your template",
      group: OWN_GROUP,
      when: "Your own template",
      subject: s.subject,
      body: s.body,
      shortSubject: null,
      own: true,
      edited: false,
      format: formatOf(s.format),
      made: madeOf(s)
    }));
    own.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id));
    return [...out, ...own];
  }
  var TAGS = /* @__PURE__ */ new Set([
    "a",
    "b",
    "blockquote",
    "br",
    "center",
    "div",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "li",
    "ol",
    "p",
    "s",
    "span",
    "strong",
    "sub",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul"
  ]);
  var VOID_TAGS = /* @__PURE__ */ new Set(["br", "hr", "img"]);
  var DROP_WHOLE = /* @__PURE__ */ new Set([
    "applet",
    "audio",
    "canvas",
    "embed",
    "frameset",
    "iframe",
    "math",
    "noembed",
    "noframes",
    "noscript",
    "object",
    "plaintext",
    "script",
    "select",
    "style",
    "svg",
    "template",
    "textarea",
    "title",
    "video",
    "xmp"
  ]);
  var BLOCK = "p|div|table|tbody|thead|tfoot|tr|td|th|ul|ol|li|h[1-6]|hr|br|blockquote|center";
  var STYLES = /* @__PURE__ */ new Set([
    "background-color",
    "background-image",
    "background-position",
    "background-repeat",
    "border",
    "border-bottom",
    "border-collapse",
    "border-color",
    "border-left",
    "border-radius",
    "border-right",
    "border-spacing",
    "border-style",
    "border-top",
    "border-width",
    "color",
    "display",
    "font-family",
    "font-size",
    "font-style",
    "font-weight",
    "height",
    "letter-spacing",
    "line-height",
    "margin",
    "margin-bottom",
    "margin-left",
    "margin-right",
    "margin-top",
    "max-width",
    "min-height",
    "padding",
    "padding-bottom",
    "padding-left",
    "padding-right",
    "padding-top",
    "table-layout",
    "text-align",
    "text-decoration",
    "text-transform",
    "vertical-align",
    "width"
  ]);
  var QUIET_ATTR = /^(data-|aria-|class$|id$|target$|rel$|role$|draggable$|contenteditable$|loading$|referrerpolicy$|srcset$|sizes$)/;
  var PLACEHOLDER = /^PASTE-LINK-\d{1,2}$/;
  var ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    tab: "	",
    newline: "\n",
    colon: ":",
    lpar: "(",
    rpar: ")",
    sol: "/",
    bsol: "\\"
  };
  function decode(text) {
    return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));?/gi, (all, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? all;
      const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return code > 0 && code <= 1114111 && !(code >= 55296 && code <= 57343) ? String.fromCodePoint(code) : "";
    });
  }
  var escapeHtml = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  var safeText = (text) => text.replace(/&(?!(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});)/gi, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  var SPACES = /[\u0000-\u0020\u007f-\u00a0\u2028\u2029]+/g;
  function safeUrl(raw, picture) {
    const url = raw.replace(SPACES, "");
    if (!url || url.length > 1e3 || url.includes("\\")) return null;
    if (!picture && (PLACEHOLDER.test(url) || /^#[\w/=&?.-]*$/.test(url))) return url;
    if (picture ? /^https:\/\/[^/]/i.test(url) : /^https?:\/\/[^/]/i.test(url)) return url;
    if (/^\/(?!\/)/.test(url)) return url;
    return !picture && /^\w+\.php([?#]|$)/i.test(url) ? `/${url}` : null;
  }
  function safeStyle(raw, removed) {
    const out = [];
    for (const part of raw.split(/;(?![^(]*\))/)) {
      const at = part.indexOf(":");
      if (at < 0) continue;
      const prop = part.slice(0, at).trim().toLowerCase();
      const value = part.slice(at + 1).replace(/!\s*important/gi, "").replace(/\s+/g, " ").trim();
      if (!prop || !value) continue;
      if (prop === "background-image") {
        const url = /^url\(\s*['"]?(https:\/\/[^'"()\s\\]+)['"]?\s*\)$/i.exec(value)?.[1];
        if (url && url.length <= 1e3) out.push(`${prop}:url(${url})`);
        else removed.add(prop);
        continue;
      }
      const bad = value.length > 200 || /[\\<>{}@&]|\/\*|url\s*\(|expression|script:/i.test(value) || prop.startsWith("margin") && /-\s*[\d.]/.test(value);
      if (!STYLES.has(prop) || bad) {
        if (!prop.startsWith("-") && !prop.startsWith("mso")) removed.add(prop);
        continue;
      }
      out.push(`${prop}:${value}`);
    }
    return out.length > 0 ? `${out.join(";")};` : "";
  }
  var SIZE = /^\d{1,4}%?$/;
  function safeAttributes(tag, raw, removed) {
    const kept = /* @__PURE__ */ new Map();
    for (const m of raw.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      const name = m[1].toLowerCase();
      const value = decode(m[2] ?? m[3] ?? m[4] ?? "");
      if (kept.has(name)) continue;
      let ok = null;
      if (name === "style") ok = safeStyle(value, removed) || null;
      else if (name === "href" && tag === "a") ok = safeUrl(value, false);
      else if (name === "src" && tag === "img") ok = safeUrl(value, true);
      else if (name === "alt" && tag === "img" || name === "title") ok = value.slice(0, 200);
      else if ((name === "width" || name === "height") && /^(img|table|td|th|hr)$/.test(tag)) ok = SIZE.test(value.trim()) ? value.trim() : null;
      else if (/^(colspan|rowspan)$/.test(name) && /^t[dh]$/.test(tag)) ok = /^\d{1,2}$/.test(value) ? value : null;
      else if (/^(border|cellpadding|cellspacing)$/.test(name) && /^(table|img)$/.test(tag)) ok = /^\d{1,2}$/.test(value) ? value : null;
      else if (/^(align|valign)$/.test(name)) ok = /^[a-z]{3,8}$/i.test(value) ? value.toLowerCase() : null;
      if (ok != null) kept.set(name, ok);
      else if (name === "href" && value) removed.add("a link that is not a web address");
      else if (name === "src" && value) removed.add("a picture that is not on https");
      else if (name !== "style" && !QUIET_ATTR.test(name)) removed.add(name);
    }
    return [...kept].map(([k, v]) => ` ${k}="${escapeHtml(v)}"`).join("");
  }
  function cleanHtml(source) {
    const removed = /* @__PURE__ */ new Set();
    const open = [];
    let out = "";
    const closeTo = (index) => {
      while (open.length > index) out += `</${open.pop()}>`;
    };
    const text = source.replace(/\r\n?/g, "\n").replace(/\u0000/g, "");
    const token = /<!--[\s\S]*?(?:-->|$)|<[!?][^>]*(?:>|$)|<(\/?)([a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
    let at = 0;
    for (let m = token.exec(text); m; m = token.exec(text)) {
      out += safeText(text.slice(at, m.index));
      at = token.lastIndex;
      const tag = m[2]?.toLowerCase();
      if (!tag) continue;
      if (m[1]) {
        const i = open.lastIndexOf(tag);
        if (i >= 0) closeTo(i);
        continue;
      }
      if (DROP_WHOLE.has(tag)) {
        removed.add(tag);
        const end = new RegExp(`</${tag}[^>]*>`, "gi");
        end.lastIndex = at;
        at = end.exec(text) ? end.lastIndex : text.length;
        token.lastIndex = at;
        continue;
      }
      if (!TAGS.has(tag)) {
        removed.add(tag);
        continue;
      }
      if (tag === "a" && open.includes("a")) closeTo(open.lastIndexOf("a"));
      const attributes = safeAttributes(tag, m[3], removed);
      if (tag === "img" && !attributes.includes(' src="')) continue;
      out += `<${tag}${attributes}>`;
      if (!VOID_TAGS.has(tag)) open.push(tag);
    }
    out += safeText(text.slice(at));
    closeTo(0);
    return { html: out.trim(), removed: [...removed] };
  }
  function tightHtml(source) {
    return cleanHtml(source).html.replace(/\s+/g, " ").replace(new RegExp(`(</?(?:${BLOCK})(?: [^>]*)?>) +`, "g"), "$1").replace(new RegExp(` +(?=</?(?:${BLOCK})[ >])`, "g"), "");
  }
  function htmlLinks(source) {
    return [...cleanHtml(source).html.matchAll(/<a(?: [^>]*?)? href="([^"]*)"/g)].map((m) => {
      const href = decode(m[1]);
      return PLACEHOLDER.test(href) ? null : href.startsWith("/") ? `https://www.torn.com${href}` : href;
    });
  }
  var bullets = (lines) => lines.map((l) => `• ${l}`).join("\n");
  function fillList(text, code, lines) {
    if (!text.includes(code)) return text;
    if (lines.length > 0) return text.split(code).join(bullets(lines));
    const paragraphs = text.split("\n\n");
    const out = [];
    paragraphs.forEach((p, i) => {
      if (!p.includes(code)) {
        out.push(p);
        return;
      }
      const rows = p.split("\n");
      const kept = rows.filter((r) => r.trim() !== code).map((r) => r.split(code).join("").trimEnd());
      const last = kept.length - 1;
      if (last < 0) return;
      if (kept[last].endsWith(":")) {
        if (i > 0 && kept.length === 1) return;
        kept[last] = `${kept[last].slice(0, -1)}.`;
      }
      out.push(kept.join("\n"));
    });
    return out.join("\n\n");
  }
  function fillHtml(source, ctx, us) {
    const list2 = (lines) => lines.length > 0 ? lines.map((l) => `• ${escapeHtml(l)}`).join("<br>") : "Nothing right now";
    const values = [
      ["{flags}", list2(ctx.flags)],
      ["{rules}", list2(ctx.rules)],
      ["{recruit steps}", list2(ctx.recruitSteps)],
      ["{faction}", escapeHtml(us)],
      ["{sender}", escapeHtml(ctx.senderName ?? us)],
      ["{name}", escapeHtml(ctx.memberName)]
    ];
    return tightHtml(source).replace(/ href="PASTE-LINK-\d+"/g, "").replace(/<[^>]*>|\{(?:flags|rules|recruit steps|faction|sender|name)\}/g, (part) => part.startsWith("<") ? values.slice(3).reduce((t, [code, v]) => t.split(code).join(v), part) : values.find(([code]) => code === part)[1]);
  }
  function fillTemplate(template, ctx) {
    const faction = ctx.factionName?.trim() || null;
    const us = faction ?? "the faction";
    const words = (text) => text.split("{faction}").join(us).split("{sender}").join(ctx.senderName ?? us).split("{name}").join(ctx.memberName);
    let body = template.body;
    if (template.format === "html") body = fillHtml(body, ctx, us);
    else body = words(fillWords(body, ctx)).slice(0, TEMPLATE_BODY_MAX);
    let subject = words(template.subject).trim();
    const noName = !faction && template.subject.includes("{faction}");
    if (template.shortSubject && (noName || subject.length > TEMPLATE_SUBJECT_MAX)) subject = template.shortSubject;
    return { subject: subject.slice(0, TEMPLATE_SUBJECT_MAX).trim(), body };
  }
  function fillWords(text, ctx) {
    let body = text;
    if (!ctx.senderName) {
      body = body.split("\n").filter((l) => l.trim() !== "— {sender}").join("\n").replace(/it’s \{sender\} from /g, "this is ").trimEnd();
    }
    body = fillList(body, "{flags}", ctx.flags);
    body = fillList(body, "{rules}", ctx.rules);
    return fillList(body, "{recruit steps}", ctx.recruitSteps);
  }

  // src/model/read.ts
  function obj(value) {
    return value != null && typeof value === "object" && !Array.isArray(value) ? value : {};
  }
  function num(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const n = Number(value);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  }
  function str(value) {
    return typeof value === "string" && value.trim() !== "" ? value : null;
  }

  // src/model/compose.ts
  var onComposePage = (pathname, hash) => pathname === "/messages.php" && /[#/&?]p=compose\b/.test(hash);
  var recipientText = (p) => `${p.name} [${p.id}]`;
  function recipientOf(value, roster) {
    const text = value.trim();
    const m = /^(.*?)\s*\[(\d+)\]$/.exec(text);
    if (m) {
      const id = Number(m[2]);
      return { id, name: m[1].trim() || roster.find((p) => p.id === id)?.name || `ID ${id}` };
    }
    return text ? roster.find((p) => p.name.toLowerCase() === text.toLowerCase()) ?? null : null;
  }
  var WRITE_MARK = "ovs=write";
  var writeUrl = (id) => `https://www.torn.com/messages.php#/p=compose&XID=${id}&${WRITE_MARK}`;
  function writeTarget(hash) {
    if (!hash.includes(WRITE_MARK)) return null;
    const id = Number(/[&?]XID=(\d+)/.exec(hash)?.[1]);
    return Number.isInteger(id) && id > 0 ? id : null;
  }
  function parseTemplates(raw) {
    const o = obj(raw);
    const saved = (Array.isArray(o.templates) ? o.templates : []).map(obj).map((t) => ({
      id: str(t.id) ?? "",
      name: str(t.name),
      subject: str(t.subject) ?? "",
      body: str(t.body) ?? "",
      format: str(t.format),
      created_by_name: str(t.created_by_name),
      created_at: str(t.created_at),
      updated_by_name: str(t.updated_by_name),
      updated_at: str(t.updated_at)
    })).filter((t) => t.id && t.subject && t.body);
    const fill = obj(o.fill);
    const lines = (v) => Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
    return {
      templates: mergeTemplates(saved),
      fill: { faction: str(fill.faction), sender: str(fill.sender), rules: lines(fill.rules), recruitSteps: lines(fill.recruit_steps) }
    };
  }
  function writeMail(set, id, to, issues) {
    const template = set.templates.find((t) => t.id === id);
    if (!template) return null;
    const mail = fillTemplate(template, {
      memberName: to?.name ?? "[name]",
      factionName: set.fill.faction,
      senderName: set.fill.sender,
      flags: issues,
      rules: set.fill.rules,
      recruitSteps: set.fill.recruitSteps
    });
    return { ...mail, format: template.format };
  }
  function missingLinks(set, id) {
    const t = set.templates.find((x) => x.id === id);
    return t?.format === "html" ? htmlLinks(t.body).filter((href) => href == null).length : 0;
  }
  var isRichMail = (editorHtml) => /<(?:img|a|table)\b[^>]/i.test(cleanHtml(editorHtml).html);
  var OLD_FLAGS_MS = 24 * 36e5;
  function oldFlagsAge(set, id, to, v, nowMs) {
    const t = set.templates.find((x) => x.id === id);
    if (!t || !to || !v || !`${t.subject} ${t.body}`.includes("{flags}")) return null;
    if (!v.issues[to.id]?.length || !v.storedFlags.includes(to.id)) return null;
    const at = v.flagsAsOf ? Date.parse(v.flagsAsOf) : Number.NaN;
    const age = nowMs - at;
    return Number.isFinite(age) && age > OLD_FLAGS_MS ? age : null;
  }
  function parseMails(raw) {
    const out = {};
    const rows = obj(raw).mails;
    for (const m of (Array.isArray(rows) ? rows : []).map(obj)) {
      const id = num(m.member_id);
      const at = str(m.sent_at);
      const body = str(m.body);
      if (id == null || !at || !body) continue;
      (out[id] ??= []).push({ by: str(m.created_by_name) ?? "leadership", at, subject: str(m.subject) ?? "No subject", body, template: str(m.template_name) });
    }
    for (const mails of Object.values(out)) mails.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    return out;
  }
  var MONTHS2 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function mailStamp(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return `${MONTHS2[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} · ${iso8(d)} TCT`;
  }
  var iso8 = (d) => d.toISOString().slice(11, 16);
  function sendOutcome(s) {
    const text = s.notice.toLowerCase();
    if (/\b(not|n't|unable|cannot|error|failed|invalid|must|please)\b|n't/.test(text)) return "failed";
    if (/\b(has been|was|been|successfully|message) sent\b|\bsent (to|successfully)\b/.test(text)) return "sent";
    if (s.movedOn) return "failed";
    return s.formGone || s.emptied ? "sent" : "waiting";
  }

  // src/ui/dom.ts
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === void 0 || v === false) continue;
      if (typeof v === "function") {
        el.addEventListener(k.replace(/^on/, "").toLowerCase(), (e) => {
          if (e.isTrusted) v(e);
        });
      } else if (v === true) el.setAttribute(k, "");
      else el.setAttribute(k, v);
    }
    for (const c of children) {
      if (c === null || c === void 0 || c === false) continue;
      el.append(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    }
    return el;
  }
  function logoIcon(size = 18) {
    return svgIcon(size, "none", [
      ["path", { d: "M12 23C6.500 17.500 3.500 13.700 3.500 9.500a8.500 8.500 0 0 1 17 0c0 4.200-3 8-8.500 13.500z", fill: "#ff1f2d" }],
      ["circle", { cx: "12", cy: "9.500", r: "5.600", fill: "#fff", stroke: "#0b0b0d", "stroke-width": "1.500" }],
      ["circle", { cx: "12", cy: "9.500", r: "2.600", fill: "#0b0b0d" }],
      ["circle", { cx: "13", cy: "8.500", r: "0.800", fill: "#fff" }]
    ]);
  }
  function mailIcon(size = 16) {
    return svgIcon(size, "currentColor", [["path", { d: "M3 5h18v14H3zM3 7l9 6 9-6", "stroke-linejoin": "round" }]]);
  }
  function svgIcon(size, stroke, parts) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    for (const [k, v] of Object.entries({ width: String(size), height: String(size), viewBox: "0 0 24 24", fill: "none", stroke, "stroke-width": "2", "stroke-linecap": "round", "aria-hidden": "true" })) {
      svg.setAttribute(k, v);
    }
    for (const [tag, attrs] of parts) {
      const el = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      svg.append(el);
    }
    return svg;
  }

  // src/model/format.ts
  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(sec));
    if (s < 60) return "<1m";
    const d = Math.floor(s / 86400);
    const h2 = Math.floor(s % 86400 / 3600);
    const m = Math.floor(s % 3600 / 60);
    if (d > 0) return h2 > 0 ? `${d}d ${h2}h` : `${d}d`;
    if (h2 > 0) return m > 0 ? `${h2}h ${m}m` : `${h2}h`;
    return `${m}m`;
  }
  function formatNumber(n) {
    return Math.round(n).toLocaleString("en-US");
  }

  // src/model/bank.ts
  function parseBankQueue(raw) {
    const o = obj(raw);
    const list2 = Array.isArray(o.requests) ? o.requests : [];
    return {
      banker: o.banker === true,
      canView: o.canView === true,
      linked: o.linked === true,
      requests: list2.map((r) => {
        const q = obj(r);
        const id = num(q.id);
        if (id == null) return null;
        const give = str(q.give_url);
        return {
          id,
          playerId: num(q.player_id) ?? 0,
          playerName: str(q.player_name) ?? "member",
          owed: num(q.owed) ?? num(q.amount) ?? 0,
          status: str(q.status) ?? "open",
          claimedBy: str(q.claimed_by_name),
          claimedByMe: q.claimed_by_me === true,
          mustBeOnline: q.must_be_online === true,
          online: typeof q.online === "boolean" ? q.online : null,
          balanceAtRequest: num(q.balance_at_request),
          // Only Torn's own give page, never anything else a reply might carry.
          giveUrl: give && give.startsWith("https://www.torn.com/factions.php?") ? give : null,
          memo: str(q.note)
        };
      }).filter((r) => r != null)
    };
  }
  function shortMoney(n) {
    const a = Math.abs(n);
    const sign = n < 0 ? "−" : "";
    if (a >= 1e9) return `${sign}$${trim(a / 1e9)}b`;
    if (a >= 1e6) return `${sign}$${trim(a / 1e6)}m`;
    if (a >= 1e3) return `${sign}$${trim(a / 1e3)}k`;
    return `${sign}$${Math.round(a)}`;
  }
  function trim(x) {
    return x >= 100 ? x.toFixed(1).replace(/\.0$/, "") : x >= 10 ? x.toFixed(1).replace(/\.0$/, "") : x.toFixed(2).replace(/\.?0+$/, "");
  }

  // src/content/host.ts
  var current = null;
  function setHost(h2) {
    current = h2;
  }
  function host() {
    if (!current) throw new Error("Overseer's page tools were not started.");
    return current;
  }

  // src/content/page.ts
  var SITE = "https://tornoverseer.com";
  function ask(m) {
    return host().send(m).catch((e) => ({
      ok: false,
      error: e instanceof Error ? e.message : String(e)
    }));
  }
  function newTab(url, text, cls = "ovs-link") {
    return h("a", { href: url, target: "_blank", rel: "noopener", class: cls }, text);
  }
  var textOf = (el) => (el.textContent ?? "").replace(/\s+/g, " ").trim();
  var isFactionPage = () => location.pathname === "/factions.php";
  var onOwnFactionPage = () => isFactionPage() && /step=your/.test(location.search);

  // src/content/lines.ts
  var FIRST = 10;
  function lineRow(row, o, side) {
    return h(
      "div",
      { class: "ovs-hrow" },
      h("b", {}, row.name),
      ...row.id == null ? [] : o.beside(row, side),
      h("span", { class: "ovs-hinfo" }, row.info)
    );
  }
  function lineEl(line, o, side) {
    const isOpen2 = o.open === line.key;
    const canOpen = line.rows.length > 0;
    const shown = o.all.has(line.key) ? line.rows : line.rows.slice(0, FIRST);
    const body = [];
    let group;
    for (const r of shown) {
      if (r.group && r.group !== group) body.push(h("div", { class: "ovs-hgroup" }, r.group));
      group = r.group;
      body.push(lineRow(r, o, side));
    }
    return h(
      "div",
      { class: "ovs-hline" },
      h(
        "button",
        {
          class: `ovs-hhead${isOpen2 ? " on" : ""}`,
          type: "button",
          disabled: !canOpen,
          "aria-expanded": canOpen ? String(isOpen2) : void 0,
          onClick: () => o.setOpen(isOpen2 ? null : line.key)
        },
        h("b", { class: `ovs-hcount ovs-t-${line.tone}` }, String(line.count)),
        h("span", { class: "ovs-htext" }, h("b", {}, line.title), h("span", {}, line.detail)),
        canOpen ? h("span", { class: "ovs-caret", "aria-hidden": "true" }, isOpen2 ? "▴" : "▾") : null
      ),
      isOpen2 ? h(
        "div",
        { class: "ovs-hbody" },
        ...body,
        line.rows.length > shown.length ? h("button", { class: "ovs-hmore", type: "button", onClick: () => {
          o.all.add(line.key);
          o.redraw();
        } }, `Show all ${line.rows.length}`) : null
      ) : null
    );
  }
  function column(title, lines, quiet, note, o, side) {
    return h(
      "div",
      { class: "ovs-hcol" },
      h("h2", { class: "ovs-cap" }, title),
      h("div", { class: "ovs-hbox" }, ...lines.map((l) => lineEl(l, o, side)), lines.length === 0 ? h("p", { class: "ovs-ok ovs-hquiet" }, quiet) : null),
      note ? h("div", { class: "ovs-muted ovs-small ovs-hnote" }, note) : null
    );
  }
  function highlightColumns(v, o, nowMs) {
    const at = v.flagsAsOf ? Date.parse(v.flagsAsOf) : Number.NaN;
    const age = Number.isFinite(at) ? nowMs - at : null;
    const foot = [];
    if (age != null && age > 6 * 36e5) foot.push(`Rule flags are from ${formatDuration(age / 1e3)} ago. They refresh when a Leader or Co-leader opens Command on Overseer.`);
    if (v.missing.length > 0) foot.push(`Couldn't read: ${v.missing.join(", ")}. Those lines may be missing.`);
    return [
      h(
        "div",
        { class: "ovs-hcols" },
        column("Members", v.members, "✓ Nobody needs anything right now.", v.note, o, "left"),
        column("Faction", v.faction, "✓ Nothing waiting.", "", o, "right")
      ),
      ...foot.map((t) => h("p", { class: "ovs-muted ovs-small" }, t))
    ];
  }
  function highlightStrip(v, compose, onRefresh) {
    return h(
      "div",
      { class: "ovs-hstrip" },
      h("b", {}, "Faction Highlights"),
      v?.online ? h("span", { class: "ovs-muted" }, "Online ", h("b", {}, `${v.online.online} / ${v.online.total}`)) : null,
      h("span", { class: "ovs-spacer" }),
      compose ? h("a", { class: "ovs-btn ovs-icon", href: "https://www.torn.com/messages.php#/p=compose", title: "Compose mail", "aria-label": "Compose mail" }, mailIcon(16)) : null,
      newTab(`${SITE}/faction/command`, "Open on Overseer ↗"),
      h("button", { class: "ovs-btn", type: "button", onClick: onRefresh }, "Refresh")
    );
  }

  // src/content/tornStyle.ts
  var TORN_CSS = `
[data-ovs-hidden] { display: none !important; }
.ovs { --o-bg:#141417; --o-tile:#1b1b20; --o-line:#2b2b33; --o-text:#ececef; --o-muted:#9d9da6;
  --o-accent:#e23b3b; --o-ok:#7fd65a; --o-warn:#f0b54a; --o-bad:#ff6b6b; --o-info:#7aa7ff;
  font: 12px/1.4 Arial, Helvetica, sans-serif; color: var(--o-text); box-sizing: border-box; text-align: left; }
.ovs [hidden] { display: none; }
.ovs *, .ovs *::before, .ovs *::after { box-sizing: border-box; }
.ovs .ovs-muted { color: var(--o-muted); }
.ovs .ovs-ok { color: var(--o-ok); }
.ovs .ovs-warn { color: var(--o-warn); }
.ovs .ovs-bad { color: var(--o-bad); }
.ovs .ovs-small { font-size: 11px; }
.ovs p { margin: 4px 0; }
.ovs .ovs-spacer { flex: 1; }
.ovs a.ovs-link { color: var(--o-info); text-decoration: none; }
.ovs a.ovs-link:hover { text-decoration: underline; }
.ovs .ovs-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 24px; padding: 0 10px;
  border: 1px solid var(--o-line); border-radius: 5px; background: var(--o-tile); color: var(--o-text); font: inherit; font-weight: bold;
  cursor: pointer; text-decoration: none; white-space: nowrap; }
.ovs .ovs-btn:hover { border-color: #45454f; }
.ovs .ovs-btn[disabled] { opacity: .55; cursor: default; }
.ovs .ovs-btn.ovs-primary { background: var(--o-accent); border-color: var(--o-accent); color: #fff; }
.ovs .ovs-cap { white-space: nowrap; font-size: 10px; font-weight: bold; letter-spacing: .06em; text-transform: uppercase; color: var(--o-muted); }

/* sidebar block */
.ovs-side { margin: 0 0 6px; background: var(--o-bg); border: 1px solid var(--o-line); border-radius: 5px; overflow: hidden; }
.ovs-side .ovs-side-head { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; height: 30px; padding: 0 8px;
  cursor: pointer; background: linear-gradient(#26262c, #1c1c21); color: var(--o-text); font: bold 12px Arial, Helvetica, sans-serif; }
.ovs-side .ovs-side-title { flex: 0 0 auto; }
.ovs-side .ovs-side-sum { flex: 1; text-align: right; color: var(--o-warn); font-weight: bold; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ovs-side .ovs-caret { color: var(--o-muted); }
.ovs-side .ovs-side-body { padding: 6px 8px 8px; display: flex; flex-direction: column; gap: 5px; }
.ovs .ovs-kv { display: flex; justify-content: space-between; gap: 6px; }
.ovs .ovs-kv span { color: var(--o-muted); }
.ovs .ovs-box { display: flex; flex-direction: column; gap: 5px; padding: 7px; border: 1px solid var(--o-line); border-radius: 5px; background: var(--o-tile); }
.ovs .ovs-box-top { display: flex; justify-content: space-between; align-items: baseline; gap: 6px; }
.ovs .ovs-big { font-size: 16px; font-weight: bold; }
.ovs .ovs-input { width: 100%; height: 26px; padding: 0 7px; border: 1px solid var(--o-line); border-radius: 4px; background: #0d0d10; color: var(--o-text); font: inherit; }
.ovs .ovs-memo-input { height: auto; min-height: 40px; padding: 4px 7px; resize: vertical; box-sizing: border-box; }
.ovs .ovs-memo { color: var(--o-text); overflow-wrap: anywhere; }
.ovs .ovs-chips { display: flex; flex-wrap: wrap; gap: 3px; }
.ovs .ovs-chip { flex: 1 1 auto; height: 22px; padding: 0 4px; border: 1px solid var(--o-line); border-radius: 4px; background: #0d0d10; color: var(--o-text); font: inherit; cursor: pointer; }
.ovs .ovs-chip:hover { border-color: #45454f; }
.ovs .ovs-check { display: flex; align-items: center; gap: 5px; color: var(--o-muted); cursor: pointer; }
.ovs .ovs-check input { margin: 0; accent-color: var(--o-accent); }
.ovs .ovs-qrow { display: flex; flex-direction: column; gap: 3px; padding-top: 5px; border-top: 1px solid var(--o-line); }
.ovs .ovs-row-actions { display: flex; gap: 4px; }
.ovs .ovs-links { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 10px; padding-top: 2px; }

/* role weights on Torn's crime cards */
.ovs-w { display: inline-block; margin-left: 5px; padding: 0 4px; border-radius: 3px; background: #2a2a31; color: #c9c9d1;
  font: bold 10px/15px Arial, Helvetica, sans-serif; vertical-align: middle; white-space: nowrap; }
.ovs-w.ovs-w-top { background: #3a2a10; color: #f0b54a; }

/* leaders' strip above the crime tabs */
.ovs-strip { display: flex; align-items: center; gap: 8px; margin: 6px 0; padding: 6px 10px; border: 1px solid var(--o-line); border-left: 3px solid var(--o-accent);
  border-radius: 5px; background: var(--o-bg); }

/* our tab beside Torn's crime tabs */
.ovs-tab { position: relative; display: inline-flex !important; align-items: center; gap: 4px; }
.ovs-tab svg { flex: 0 0 auto; }
.ovs-tab.ovs-tab-on { box-shadow: inset 0 -2px 0 #e23b3b; font-weight: bold; }

/* bars: under Torn's faction tabs, and on the Compose page */
.ovs-fbars { display: flex; flex-direction: column; margin: 0; }
.ovs-under { margin-top: 14px; }
.ovs-ftabbar { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; height: 32px; padding: 0 12px;
  background: #3a3a3a; border-top: 1px solid #555; border-bottom: 2px solid transparent; color: #fff; font: bold 13px Arial, Helvetica, sans-serif; cursor: pointer; }
.ovs-ftabbar:hover { background: #484848; }
.ovs-ftabbar.ovs-ftab-on { background: #555; border-bottom-color: #e23b3b; }
.ovs-ftabbar:focus-visible, .ovs-ftabbar button:focus-visible, .ovs button:focus-visible, .ovs a:focus-visible { outline: 2px solid #7aa7ff; outline-offset: -2px; }
.ovs-ftabbar b { text-transform: uppercase; }
.ovs .ovs-ftabbar .ovs-muted, .ovs .ovs-ftabbar .ovs-caret { color: #d0d0d6; font-weight: normal; }
.ovs-split { cursor: default; }
.ovs-split-main { all: unset; flex: 1; display: flex; align-items: center; gap: 8px; height: 100%; cursor: pointer; }
.ovs-split-caret { all: unset; padding: 0 4px; cursor: pointer; color: #d0d0d6; }
.ovs .ovs-split a.ovs-link { font-weight: normal; color: #b9d1ff; }
.ovs-drop { display: flex; flex-direction: column; gap: 10px; padding: 10px 12px 12px; background: var(--o-bg); border: 1px solid var(--o-line); border-top: 0; font-size: 13px; }

/* Faction Highlights */
.ovs .ovs-hstrip { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 18px; }
.ovs .ovs-icon { width: 30px; padding: 0; }
.ovs .ovs-hcols { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; align-items: start; }
@media (max-width: 780px) { .ovs .ovs-hcols { grid-template-columns: minmax(0, 1fr); } }
.ovs .ovs-hcol h2 { margin: 0 0 5px; font-size: 11px; }
.ovs .ovs-hbox { border: 1px solid var(--o-line); border-radius: 6px; background: var(--o-tile); }
.ovs .ovs-hquiet { padding: 8px 10px; margin: 0; }
.ovs .ovs-hnote { margin-top: 5px; }
.ovs .ovs-hline + .ovs-hline { border-top: 1px solid var(--o-line); }
.ovs .ovs-hhead { all: unset; box-sizing: border-box; display: flex; align-items: center; gap: 12px; width: 100%; padding: 7px 10px; cursor: pointer; }
.ovs .ovs-hhead[disabled] { cursor: default; }
.ovs .ovs-hhead:hover:not([disabled]), .ovs .ovs-hhead.on { background: #26262d; }
.ovs .ovs-hcount { width: 30px; flex: none; text-align: right; font-size: 19px; }
.ovs .ovs-t-red { color: var(--o-bad); } .ovs .ovs-t-amber { color: var(--o-warn); } .ovs .ovs-t-blue { color: #6fa4ff; }
.ovs .ovs-t-green { color: var(--o-ok); } .ovs .ovs-t-muted { color: var(--o-muted); }
.ovs .ovs-htext { flex: 1; min-width: 0; }
.ovs .ovs-htext b, .ovs .ovs-htext span { display: block; }
.ovs .ovs-htext span { font-size: 12px; color: #b0b0b9; }
.ovs .ovs-hbody { padding: 4px 10px 8px 52px; background: var(--o-bg); }
.ovs .ovs-hgroup { margin-top: 6px; font-size: 11px; font-weight: bold; color: #b0b0b9; }
.ovs .ovs-hrow { display: flex; align-items: center; gap: 8px; min-height: 32px; font-size: 12px; }
.ovs .ovs-hinfo { flex: 1; min-width: 0; text-align: right; color: #b0b0b9; overflow-wrap: anywhere; }
.ovs .ovs-hmore { all: unset; padding: 4px 6px; cursor: pointer; color: var(--o-info); }
.ovs .ovs-hmore:hover { text-decoration: underline; }
.ovs .ovs-btn.ovs-picked, .ovs .ovs-btn.ovs-mailed { border-color: #3f6b2e; background: #182014; }
.ovs .ovs-btn.ovs-mailed { color: var(--o-ok); }
.ovs .ovs-popwrap { position: relative; flex: none; }
.ovs .ovs-pop { position: absolute; top: 100%; z-index: 100000; width: 340px; max-width: 80vw; padding-top: 4px; }
.ovs .ovs-pop[hidden] { display: none; }
.ovs .ovs-pop-left { left: 0; } .ovs .ovs-pop-right { right: 0; }
.ovs .ovs-pop-box { max-height: 300px; overflow-y: auto; border: 1px solid #4a4a55; border-radius: 6px; background: #202027; box-shadow: 0 8px 24px rgba(0,0,0,.55); }
.ovs .ovs-pop-mail { padding: 10px 12px; }
.ovs .ovs-pop-mail + .ovs-pop-mail { border-top: 1px solid #3b3b45; }
.ovs .ovs-pop-subject { display: block; margin: 6px 0 4px; font-size: 13px; }
.ovs .ovs-pop-body { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
.ovs .ovs-tpl { display: flex; align-items: center; gap: 12px; padding: 6px 10px; }
.ovs .ovs-tpl + .ovs-tpl { border-top: 1px solid var(--o-line); }
.ovs .ovs-made { flex: 0 0 170px; min-width: 0; overflow-wrap: anywhere; font-size: 12px; color: #b0b0b9; }
.ovs .ovs-made b, .ovs .ovs-made span { display: block; }
.ovs .ovs-made b { font-size: 13px; color: #ececef; }
.ovs .ovs-usecol { flex: 0 0 64px; }
.ovs .ovs-tpl-head, .ovs .ovs-tpl-head .ovs-htext { font-size: 12px; color: #b0b0b9; }
@media (max-width: 560px) { .ovs .ovs-made { flex-basis: 104px; } .ovs .ovs-tpl { gap: 8px; } }

/* War Room */
.ovs .ovs-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ovs .ovs-mine { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 8px 10px; border: 1px solid #3f6b2e; border-radius: 6px; background: #182014; }
.ovs .ovs-score { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 4px; }
.ovs .ovs-side-score { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ovs .ovs-side-score b { font-size: 22px; }
.ovs .ovs-right { text-align: right; align-items: flex-end; }
.ovs .ovs-vs { display: flex; flex-direction: column; align-items: center; gap: 2px; text-align: center; font-size: 14px; }
.ovs .ovs-meter { display: flex; flex-direction: column; gap: 4px; }
.ovs .ovs-bar { height: 6px; border-radius: 3px; background: #26262c; overflow: hidden; }
.ovs .ovs-bar > div { height: 100%; background: var(--o-ok); border-radius: 3px; }
.ovs .ovs-two { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.ovs .ovs-statrow { display: flex; flex-wrap: wrap; gap: 4px 10px; }
.ovs .ovs-list { display: flex; flex-direction: column; border: 1px solid var(--o-line); border-radius: 6px; background: var(--o-tile); padding: 2px 8px; }
.ovs .ovs-mrow { display: flex; align-items: center; gap: 6px; min-height: 28px; border-top: 1px solid var(--o-line); }
.ovs .ovs-mrow:first-child { border-top: 0; }
.ovs .ovs-dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; background: #55555f; }
.ovs .ovs-dot-online { background: var(--o-ok); }
.ovs .ovs-dot-idle { background: var(--o-warn); }
.ovs .ovs-seg-wrap { flex-wrap: wrap; }
.ovs .ovs-seg button[disabled] { opacity: .6; cursor: default; }
.ovs .ovs-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ovs .ovs-trow { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-top: 1px solid var(--o-line); }
.ovs .ovs-trow:first-child { border-top: 0; }
.ovs .ovs-trow-mine { box-shadow: inset 3px 0 0 var(--o-ok); padding-left: 6px; }
.ovs .ovs-trow-avoid { opacity: .6; }
.ovs .ovs-tmain { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ovs .ovs-tname { display: flex; align-items: center; gap: 6px; }
.ovs .ovs-claim { width: 150px; display: flex; flex-direction: column; align-items: flex-start; gap: 2px; }
.ovs .ovs-select { height: 24px; border: 1px solid var(--o-line); border-radius: 5px; background: #0d0d10; color: var(--o-text); font: inherit; }
.ovs .ovs-badge { padding: 0 5px; border-radius: 3px; font-size: 10px; font-weight: bold; }
.ovs .ovs-badge-pri { background: #3a2a10; color: var(--o-warn); }
.ovs .ovs-badge-avoid { background: #3a1414; color: var(--o-bad); }
.ovs .ovs-note { color: #c9c9d1; font-style: italic; }
.ovs .ovs-info { color: var(--o-info); }
.ovs .ovs-dot-k-hospital { background: var(--o-bad); }
.ovs .ovs-dot-k-travel { background: var(--o-info); }
.ovs .ovs-dot-k-jail { background: #b07cff; }

/* panels (OC Ledger, Command) */
.ovs-panel { margin: 8px 0; padding: 10px 12px; background: var(--o-bg); border: 1px solid var(--o-line); border-radius: 6px; display: flex; flex-direction: column; gap: 8px; }
.ovs .ovs-panel-head { display: flex; align-items: center; gap: 8px; font-size: 14px; }
.ovs .ovs-tag { padding: 1px 6px; border-radius: 3px; background: #2a1414; color: #ff8d8d; font-size: 10px; font-weight: bold; }
.ovs .ovs-seg { display: inline-flex; border: 1px solid var(--o-line); border-radius: 5px; overflow: hidden; }
.ovs .ovs-seg button { height: 24px; padding: 0 10px; border: 0; background: transparent; color: var(--o-muted); font: inherit; cursor: pointer; }
.ovs .ovs-seg button.on { background: #2a2a31; color: var(--o-text); font-weight: bold; }
.ovs .ovs-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 6px; }
.ovs .ovs-tile { display: flex; flex-direction: column; gap: 2px; padding: 8px; border: 1px solid var(--o-line); border-radius: 6px; background: var(--o-tile); }
.ovs .ovs-tile b { font-size: 15px; }
.ovs .ovs-table { width: 100%; border-collapse: collapse; }
.ovs .ovs-table th { padding: 5px 6px; text-align: right; color: var(--o-muted); font-weight: normal; border-bottom: 1px solid var(--o-line); }
.ovs .ovs-table td { padding: 6px; text-align: right; border-bottom: 1px solid var(--o-line); }
.ovs .ovs-table th:first-child, .ovs .ovs-table td:first-child { text-align: left; }
.ovs .ovs-table tr.ovs-click { cursor: pointer; }
.ovs .ovs-table tr.ovs-click:hover td { background: #1b1b20; }
.ovs .ovs-table tr.ovs-detail td { text-align: left; background: #101013; }
.ovs .ovs-low { padding: 0 4px; border-radius: 3px; background: #3a2a10; color: var(--o-warn); font-size: 10px; font-weight: bold; }
.ovs .ovs-crime { padding: 3px 0; }
.ovs .ovs-alert { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 10px; border: 1px solid #5a4415; border-radius: 6px; background: #2a2010; color: #ffe1a7; }
.ovs .ovs-sec { display: flex; align-items: baseline; gap: 8px; margin-top: 2px; }
.ovs a.ovs-attn { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; border: 1px solid var(--o-line);
  border-radius: 6px; background: var(--o-tile); color: var(--o-text); text-decoration: none; }
.ovs .ovs-card { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border: 1px solid var(--o-line); border-radius: 6px; background: var(--o-tile); }
`;

  // src/content/seal.ts
  var roots = /* @__PURE__ */ new WeakMap();
  function sealedHost(name) {
    const host2 = document.createElement("div");
    host2.dataset.ovs = name;
    host2.style.display = "block";
    const root = host2.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = TORN_CSS;
    root.append(style);
    roots.set(host2, root);
    return { host: host2, root };
  }
  function onTrusted(el, type, fn, capture = false) {
    el.addEventListener(type, (e) => {
      if (e.isTrusted) fn(e);
    }, capture);
  }

  // src/content/bars.ts
  var bars = [];
  function addBar(b) {
    bars.push(b);
  }
  var ui = {
    host: null,
    box: null,
    root: null,
    open: null,
    state: null,
    startedAt: Date.now(),
    autoOpened: false
  };
  function findFactionTabs() {
    for (const ul of document.querySelectorAll("ul")) {
      if (ul.closest("[data-ovs]") || ul.closest("#sidebarroot, #sidebar")) continue;
      const labels = [...ul.children].map((li) => textOf(li).toLowerCase());
      if (labels.length < 4 || labels.length > 14) continue;
      const has = (w) => labels.some((l) => l.startsWith(w));
      if (has("crimes") && (has("armory") || has("armoury")) && (has("upgrades") || has("controls"))) return ul;
    }
    return null;
  }
  function mount() {
    if (ui.host?.isConnected) return true;
    const ul = findFactionTabs();
    if (!ul && Date.now() - ui.startedAt < 12e3) return false;
    const fallback = ul ? null : document.querySelector("#factions, .content-wrapper, #mainContainer");
    if (!ul && !fallback) return false;
    const { host: host2, root } = sealedHost("fbars");
    ui.box = h("div", { class: "ovs ovs-fbars" });
    root.append(ui.box);
    ui.root = root;
    if (ul) {
      ul.after(host2);
      for (const li of ul.children) onTrusted(li, "click", () => setOpen(null), true);
    } else fallback.prepend(host2);
    ui.host = host2;
    return true;
  }
  var showing = () => {
    const st = ui.state;
    return st ? bars.filter((b) => b.on(st)) : [];
  };
  var drawn = "";
  function ensureBars(state) {
    ui.state = state;
    if (!onOwnFactionPage()) return;
    for (const b of bars) b.watch?.(state);
    const on = showing();
    const show = on.map((b) => b.key).join(",");
    if (!show && !ui.host?.isConnected) return;
    const fresh = !ui.host?.isConnected;
    if (show && !mount()) return;
    if (ui.open && !on.some((b) => b.key === ui.open)) setOpen(null);
    if (fresh || show !== drawn) {
      drawn = show;
      draw();
    }
    const want = new URLSearchParams(location.search).get("ovs");
    if (!ui.autoOpened && on.some((b) => b.key === want)) {
      ui.autoOpened = true;
      setOpen(want);
    }
  }
  var isOpen = (key) => ui.open === key;
  function setOpen(key) {
    if (ui.open === key) return;
    bars.find((b) => b.key === ui.open)?.closed?.();
    ui.open = key;
    draw();
    bars.find((b) => b.key === key)?.opened();
  }
  function strip(b) {
    const on = ui.open === b.key;
    return h(
      "button",
      { class: `ovs-ftabbar${on ? " ovs-ftab-on" : ""}`, type: "button", "aria-expanded": String(on), onClick: () => setOpen(on ? null : b.key) },
      logoIcon(16),
      h("b", {}, b.label),
      h("span", { class: "ovs-spacer" }),
      h("span", { class: "ovs-muted" }, b.right()),
      h("span", { class: "ovs-caret", "aria-hidden": "true" }, on ? "▴" : "▾")
    );
  }
  function draw() {
    if (!ui.box) return;
    const kids = [];
    for (const b of showing()) {
      kids.push(strip(b));
      if (ui.open === b.key) kids.push(h("div", { class: "ovs-drop" }, ...b.panel()));
    }
    ui.box.replaceChildren(...kids);
  }
  var command = {
    view: null,
    error: null,
    open: null,
    all: /* @__PURE__ */ new Set()
  };
  async function loadCommand(force) {
    const res = await ask({ type: "highlights", force });
    if (res.ok) command.view = res.view;
    command.error = res.ok ? null : res.error ?? "Couldn't load Command.";
    if (isOpen("command")) draw();
  }
  function commandPanel() {
    const v = command.view;
    return [
      highlightStrip(v, true, () => void loadCommand(true)),
      ...command.error ? [h("p", { class: "ovs-bad" }, command.error)] : [],
      ...v ? highlightColumns(v, {
        open: command.open,
        setOpen: (key) => {
          command.open = key;
          draw();
        },
        all: command.all,
        redraw: draw,
        // Opens Compose with the name filled in; the mail is logged there once sent.
        beside: (row) => [h("a", { class: "ovs-btn", href: writeUrl(row.id), "aria-label": `Write to ${row.name}` }, "Write")]
      }, Date.now()) : command.error ? [] : [h("p", { class: "ovs-muted" }, "Loading…")]
    ];
  }
  addBar({
    key: "command",
    label: "Command",
    on: (s) => s.canLead && s.prefs.tornCommand,
    right: () => "Overseer · leaders",
    panel: commandPanel,
    opened: () => void loadCommand(false)
  });

  // src/content/compose.ts
  var HL_KEY = "ui.mailHighlightsOpen";
  var TPL_KEY = "ui.mailTemplatesOpen";
  var SEND_WAIT_MS = 2e4;
  var ui2 = {
    top: null,
    topBox: null,
    bottom: null,
    bottomBox: null,
    form: null,
    hlOpen: true,
    tplOpen: true,
    line: null,
    all: /* @__PURE__ */ new Set(),
    view: null,
    error: null,
    templates: null,
    tplError: null,
    mails: {},
    loaded: false,
    /** Who Write was pressed for; the mail is logged only while the Name box still says so. */
    target: null,
    /** The template last put in the boxes, and exactly what it put there. */
    used: null,
    note: null
  };
  async function readComposePrefs() {
    const got = await host().get([HL_KEY, TPL_KEY]);
    ui2.hlOpen = got[HL_KEY] !== false;
    ui2.tplOpen = got[TPL_KEY] !== false;
  }
  var nameBox = () => ui2.form?.querySelector('input[name="sendto"]') ?? null;
  var subjectBox = () => ui2.form?.querySelector('input[name="subject"]') ?? null;
  var editorBox = () => ui2.form?.querySelector('[contenteditable="true"]') ?? null;
  var editorText = () => (editorBox()?.innerText ?? "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  var squash = (s) => s.replace(/\s+/g, "");
  var editorMark = () => [squash(editorText()), ...[...editorBox()?.querySelectorAll("img") ?? []].map((i) => i.getAttribute("src") ?? "")].join("|");
  var untouched = () => ui2.used != null && ui2.used.mark === editorMark();
  function fire(el, type) {
    const View = el.ownerDocument.defaultView ?? window;
    el.dispatchEvent(new View.Event(type, { bubbles: true }));
  }
  function setValue(input, value, events) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    for (const e of events) fire(input, e);
  }
  function fillEditorHtml(editor, html) {
    editor.focus();
    const same = () => cleanHtml(editor.innerHTML).html.replace(/\s+/g, "") === cleanHtml(html).html.replace(/\s+/g, "");
    let ok;
    try {
      document.execCommand("selectAll", false);
      document.execCommand("delete", false);
      ok = document.execCommand("insertHTML", false, html) && same();
    } catch {
      ok = false;
    }
    if (!ok) {
      const doc = new DOMParser().parseFromString(html, "text/html");
      editor.replaceChildren(...[...doc.body.childNodes].map((n) => document.importNode(n, true)));
    }
    fire(editor, "input");
  }
  function fillEditorText(editor, text) {
    editor.focus();
    const lines = text.split("\n");
    let ok;
    try {
      document.execCommand("selectAll", false);
      document.execCommand("delete", false);
      ok = true;
      lines.forEach((line, i) => {
        if (i > 0) ok = document.execCommand("insertParagraph", false) && ok;
        if (line) ok = document.execCommand("insertText", false, line) && ok;
      });
    } catch {
      ok = false;
    }
    if (!ok || squash(editor.textContent ?? "") !== squash(text)) {
      editor.replaceChildren(...lines.map((line) => {
        const p = document.createElement("p");
        if (line) p.textContent = line;
        else p.append(document.createElement("br"));
        return p;
      }));
      fire(editor, "input");
    }
  }
  var fillEditor = (editor, body, format) => format === "html" ? fillEditorHtml(editor, body) : fillEditorText(editor, body);
  var recipient = () => recipientOf(nameBox()?.value ?? "", ui2.view?.roster ?? []);
  function write(person) {
    const box2 = nameBox();
    if (!box2) return;
    setValue(box2, recipientText(person), ["change"]);
    ui2.target = person;
    ui2.note = null;
    if (ui2.used && untouched()) use(ui2.used.id);
    draw2();
  }
  function use(id) {
    const subject = subjectBox();
    const editor = editorBox();
    if (!ui2.templates || !subject || !editor) {
      ui2.note = { text: "Overseer couldn't find Torn's message box. Reload the page and try again.", bad: true };
      draw2();
      return;
    }
    const to = recipient();
    const mail = writeMail(ui2.templates, id, to, to ? ui2.view?.issues[to.id] ?? [] : []);
    if (!mail) return;
    const before = ui2.used && untouched() ? ui2.used.before : { subject: subject.value, nodes: [...editor.childNodes].map((n) => n.cloneNode(true)) };
    setValue(subject, mail.subject, ["input", "change"]);
    fillEditor(editor, mail.body, mail.format);
    ui2.used = { id, mark: editorMark(), before };
    const age = oldFlagsAge(ui2.templates, id, to, ui2.view, Date.now());
    const blank = missingLinks(ui2.templates, id);
    const warn = blank > 0 ? `${blank === 1 ? "1 link in it has" : `${blank} links in it have`} no address yet. The Leader or a Co-leader can add ${blank === 1 ? "it" : "them"} on Overseer.` : age == null ? void 0 : `These flags are ${formatDuration(age / 1e3)} old, so ${to?.name} may have fixed them since. Check before you send.`;
    ui2.note = { text: to ? `Filled in for ${to.name}. Read it over, then press Send.` : "Filled in. Pick who it is for with Write.", bad: false, undo: true, warn };
    draw2();
  }
  function undo() {
    const subject = subjectBox();
    const editor = editorBox();
    if (!ui2.used || !subject || !editor) return;
    setValue(subject, ui2.used.before.subject, ["input", "change"]);
    editor.replaceChildren(...ui2.used.before.nodes);
    fire(editor, "input");
    ui2.used = null;
    ui2.note = { text: "Your earlier text is back.", bad: false };
    draw2();
  }
  var noticeText = () => [...document.querySelectorAll("#info-msg-wrapper, .notification-message-wrap, .info-msg-cont")].map((el) => el.innerText ?? "").join(" ").replace(/\s+/g, " ").trim();
  function onSend(form) {
    const target = ui2.target;
    const to = recipient();
    const siteDraft = document.querySelector("#tocw-compose-banner.ok")?.textContent?.startsWith("Filled from Overseer");
    if (!target || to?.id !== target.id || location.hash.includes("ovw=") || siteDraft) return;
    const code = editorBox()?.innerHTML ?? "";
    const format = isRichMail(code) ? "html" : "text";
    const words = editorText();
    const body = format === "html" ? cleanHtml(code).html : words;
    if (!body) return;
    const mail = {
      member_id: target.id,
      template: ui2.used?.id ?? null,
      subject: subjectBox()?.value.trim() || "No subject",
      body,
      format,
      issues: ui2.view?.issues[target.id] ?? []
    };
    const noticeBefore = noticeText();
    const started = Date.now();
    let movedOn = false;
    const left = (e) => {
      if (!e.isTrusted) return;
      const el = e.target;
      if (!el?.closest("[data-ovs]")) movedOn = true;
    };
    window.setTimeout(() => document.addEventListener("click", left, true), 0);
    const stop = () => {
      window.clearInterval(timer);
      document.removeEventListener("click", left, true);
    };
    const timer = window.setInterval(() => {
      const notice = noticeText();
      const outcome = sendOutcome({
        notice: notice === noticeBefore ? "" : notice,
        formGone: !form.isConnected || form.offsetParent === null,
        emptied: (form.querySelector('input[name="subject"]')?.value ?? "") === "" && squash(form.querySelector('[contenteditable="true"]')?.innerText ?? "") === "",
        movedOn: movedOn || !onComposePage(location.pathname, location.hash)
      });
      if (outcome === "sent") {
        stop();
        void logMail(target, mail, words || "[pictures]");
      } else if (outcome === "failed" || Date.now() - started > SEND_WAIT_MS) {
        stop();
        ui2.note = { text: "Torn didn't say this mail was sent, so nothing was logged on Overseer.", bad: true };
        draw2();
      }
    }, 250);
  }
  async function logMail(to, mail, words) {
    const res = await ask({ type: "mailLog", mail });
    if (res.ok) {
      ui2.mails[to.id] = [{ by: res.by, at: res.at, subject: mail.subject, body: words, template: null }, ...ui2.mails[to.id] ?? []];
      ui2.note = { text: `Sent to ${to.name}. Logged on their Overseer profile.`, bad: false };
      ui2.target = null;
      ui2.used = null;
    } else ui2.note = { text: `Sent on Torn, but Overseer couldn't log it: ${res.error ?? "no answer"}.`, bad: true };
    draw2();
  }
  function toggleBar(title, open, onToggle, link) {
    return h(
      "div",
      { class: `ovs-ftabbar ovs-split${open ? " ovs-ftab-on" : ""}` },
      h(
        "button",
        { class: "ovs-split-main", type: "button", "aria-expanded": String(open), onClick: onToggle },
        logoIcon(16),
        h("b", {}, title),
        h("span", { class: "ovs-spacer" }),
        link ? null : h("span", { class: "ovs-muted" }, "Overseer · leaders"),
        link ? null : h("span", { class: "ovs-caret", "aria-hidden": "true" }, open ? "▴" : "▾")
      ),
      link,
      link ? h("button", { class: "ovs-split-caret", type: "button", "aria-label": open ? "Close" : "Open", onClick: onToggle }, open ? "▴" : "▾") : null
    );
  }
  function mailedIcon(row, side) {
    const mails = ui2.mails[row.id];
    if (!mails?.length) return null;
    const pop = h(
      "div",
      { class: `ovs-pop ovs-pop-${side}` },
      h(
        "div",
        { class: "ovs-pop-box" },
        ...mails.map(
          (m) => h(
            "div",
            { class: "ovs-pop-mail" },
            h("div", { class: "ovs-muted" }, "Sent by ", h("b", {}, m.by), ` · ${mailStamp(m.at)}`),
            h("b", { class: "ovs-pop-subject" }, m.subject),
            h("div", { class: "ovs-pop-body" }, m.body)
          )
        )
      )
    );
    pop.hidden = true;
    const show = (on) => {
      pop.hidden = !on;
      button.setAttribute("aria-expanded", String(on));
    };
    const button = h("button", {
      class: "ovs-btn ovs-icon ovs-mailed",
      type: "button",
      "aria-label": `Mail sent to ${row.name}`,
      "aria-expanded": "false",
      onClick: () => show(true),
      onFocus: () => show(true),
      onBlur: () => show(false)
    }, mailIcon(16));
    return h("span", { class: "ovs-popwrap", onMouseenter: () => show(true), onMouseleave: () => show(false) }, button, pop);
  }
  function writeButton(row) {
    const picked = recipient()?.id === row.id && ui2.target?.id === row.id;
    return h(
      "button",
      { class: `ovs-btn${picked ? " ovs-picked" : ""}`, type: "button", "aria-label": `Write to ${row.name}`, onClick: () => write({ id: row.id, name: row.name }) },
      picked ? "Added" : "Write"
    );
  }
  function noteEl() {
    if (!ui2.note) return null;
    const note = h(
      "p",
      { class: ui2.note.bad ? "ovs-bad" : "ovs-ok", role: "status" },
      ui2.note.text,
      ui2.note.undo && ui2.used ? h("button", { class: "ovs-hmore", type: "button", onClick: undo }, "Undo") : null
    );
    return ui2.note.warn ? h("div", {}, note, h("p", { class: "ovs-warn", role: "alert" }, ui2.note.warn)) : note;
  }
  function draw2() {
    if (ui2.topBox) {
      const body = !ui2.hlOpen ? null : h(
        "div",
        { class: "ovs-drop" },
        highlightStrip(ui2.view, false, () => void load(true)),
        ui2.error ? h("p", { class: "ovs-bad" }, ui2.error) : null,
        ...ui2.view ? highlightColumns(ui2.view, {
          open: ui2.line,
          setOpen: (key) => {
            ui2.line = key;
            draw2();
          },
          all: ui2.all,
          redraw: draw2,
          beside: (row, side) => [writeButton(row), mailedIcon(row, side)]
        }, Date.now()) : ui2.error ? [] : [h("p", { class: "ovs-muted" }, "Loading…")]
      );
      ui2.topBox.replaceChildren(
        toggleBar("Faction Highlights", ui2.hlOpen, () => {
          ui2.hlOpen = !ui2.hlOpen;
          void host().set({ [HL_KEY]: ui2.hlOpen });
          draw2();
        }, null),
        ...body ? [body] : []
      );
    }
    if (ui2.bottomBox) {
      const list2 = !ui2.tplOpen ? null : h(
        "div",
        { class: "ovs-drop" },
        noteEl(),
        ui2.tplError ? h("p", { class: "ovs-bad" }, ui2.tplError) : null,
        ui2.templates ? h(
          "div",
          { class: "ovs-hbox" },
          h("div", { class: "ovs-tpl ovs-tpl-head" }, h("span", { class: "ovs-htext" }, "Template"), h("span", { class: "ovs-made" }, "Made by"), h("span", { class: "ovs-usecol" })),
          ...ui2.templates.templates.map((t) => {
            const by = templateMadeBy(t);
            return h(
              "div",
              { class: "ovs-tpl" },
              h("span", { class: "ovs-htext" }, h("b", {}, t.name), h("span", {}, t.when)),
              by ? h("span", { class: "ovs-made" }, h("b", {}, by.who), h("span", {}, by.at)) : h("span", { class: "ovs-made" }, "Overseer default"),
              h("button", { class: `ovs-btn ovs-usecol${ui2.used?.id === t.id ? " ovs-picked" : ""}`, type: "button", "aria-label": `Use template: ${t.name}`, onClick: () => use(t.id) }, ui2.used?.id === t.id ? "Added" : "Use")
            );
          })
        ) : ui2.tplError ? null : h("p", { class: "ovs-muted" }, "Loading…")
      );
      ui2.bottomBox.replaceChildren(
        ...ui2.tplOpen ? [] : [noteEl()].filter((n) => n != null),
        toggleBar("Faction Templates", ui2.tplOpen, () => {
          ui2.tplOpen = !ui2.tplOpen;
          void host().set({ [TPL_KEY]: ui2.tplOpen });
          draw2();
        }, newTab(`${SITE}/faction/command#message-templates`, "Edit templates on Overseer ↗")),
        ...list2 ? [list2] : []
      );
    }
  }
  async function load(force) {
    const [hl, tpl, mails] = await Promise.all([
      ask({ type: "highlights", force }),
      ask({ type: "templates", force }),
      ask({ type: "mails", force })
    ]);
    if (hl.ok) ui2.view = hl.view;
    ui2.error = hl.ok ? null : hl.error ?? "Couldn't load the highlights.";
    if (tpl.ok) ui2.templates = tpl.set;
    ui2.tplError = tpl.ok ? null : tpl.error ?? "Couldn't load the templates.";
    if (mails.ok) ui2.mails = mails.mails;
    const id = writeTarget(location.hash);
    if (id != null && !ui2.target) {
      const person = ui2.view?.roster.find((p) => p.id === id);
      if (person) ui2.target = person;
    }
    draw2();
  }
  function ensureCompose(state) {
    if (!state.canLead || !state.prefs.tornCommand || !onComposePage(location.pathname, location.hash)) {
      ui2.top?.remove();
      ui2.bottom?.remove();
      ui2.top = ui2.bottom = ui2.topBox = ui2.bottomBox = null;
      return;
    }
    const form = document.querySelector("#editor-form");
    if (!form) return;
    if (form !== ui2.form) {
      ui2.form = form;
      ui2.used = null;
      onTrusted(form, "click", (e) => {
        const button = e.target?.closest("button, input[type=submit]");
        const label = button instanceof HTMLInputElement ? button.value : button?.textContent ?? "";
        if (label.trim().toLowerCase() === "send") onSend(form);
      }, true);
      const box2 = nameBox();
      if (box2) onTrusted(box2, "change", () => draw2());
    }
    let drew = false;
    if (!ui2.top?.isConnected) {
      const row = document.querySelector("ul.mailbox-action-wrapper");
      const { host: el, root } = sealedHost("mail-highlights");
      ui2.topBox = h("div", { class: "ovs ovs-fbars" });
      root.append(ui2.topBox);
      if (row) (row.parentElement?.classList.contains("mailbox-wrapper") ? row.parentElement : row).after(el);
      else form.before(el);
      ui2.top = el;
      drew = true;
    }
    if (!ui2.bottom?.isConnected) {
      const { host: el, root } = sealedHost("mail-templates");
      ui2.bottomBox = h("div", { class: "ovs ovs-fbars ovs-under" });
      root.append(ui2.bottomBox);
      form.after(el);
      ui2.bottom = el;
      drew = true;
    }
    if (drew) draw2();
    if (!ui2.loaded) {
      ui2.loaded = true;
      void load(false);
    }
  }

  // ../../web/src/lib/format.ts
  function formatDuration2(seconds) {
    if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "Ready";
    const total = Math.floor(seconds);
    const d = Math.floor(total / 86400);
    const h2 = Math.floor(total % 86400 / 3600);
    const m = Math.floor(total % 3600 / 60);
    const s = total % 60;
    if (d > 0) return `${d}d ${h2}h`;
    if (h2 > 0) return `${h2}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  }

  // ../../web/src/api/tornParse.ts
  var oNum = (value) => typeof value === "number" && Number.isFinite(value) ? value : typeof value === "object" && value && "value" in value && typeof value.value === "number" ? value.value : null;
  var oStr = (value) => typeof value === "string" && value.trim() ? value : null;
  var asObject = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
  function asRows(value) {
    if (Array.isArray(value)) return value.filter((r) => r && typeof r === "object");
    if (value && typeof value === "object") {
      return Object.values(value).filter((r) => r && typeof r === "object");
    }
    return [];
  }
  function toNum(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "string" && value.trim()) {
      const n = Number(value.replace(/,/g, ""));
      return Number.isFinite(n) ? n : null;
    }
    if (value && typeof value === "object" && "value" in value) return toNum(value.value);
    return null;
  }
  function onlineStatusOf(lastAction) {
    const status = (oStr(lastAction.status) ?? "").toLowerCase();
    if (status === "online") return "Online";
    if (status === "idle") return "Idle";
    return "Offline";
  }

  // ../../web/src/api/tornArmoryParse.ts
  var ARMORY_CATEGORIES = [
    "weapons",
    "armor",
    "temporary",
    "medical",
    // Candy, alcohol, energy drinks — previously folded into other selections.
    "consumables",
    "drugs",
    "boosters",
    // Tools, Materials, Enhancers, and (since Torn merged the old separate cesium
    // armory into it) Cesium-137. OC tool/material items live here only.
    "utilities",
    // Loot-crate style items; rarely stocked. Its tab only renders when non-empty.
    "loot"
  ];
  var DURABLE_CATEGORIES = /* @__PURE__ */ new Set(["weapons", "armor"]);
  var ARMORY_PAGE_LIMIT = 100;
  function parseArmoryInventoryPage(raw, category) {
    const root = asObject(raw);
    const byId = /* @__PURE__ */ new Map();
    for (const row of asRows(root.inventory)) {
      const o = asObject(row);
      const id = toNum(o.id ?? o.ID) ?? 0;
      if (id <= 0) continue;
      const amount = Math.max(0, toNum(o.amount ?? o.quantity) ?? 0);
      const loaned = o.loaned != null && typeof o.loaned === "object" ? amount : 0;
      const units = DURABLE_CATEGORIES.has(category) ? parseUnits(o) : void 0;
      const existing = byId.get(id);
      if (existing) {
        existing.quantity += amount;
        existing.loaned += loaned;
        existing.available = Math.max(0, existing.quantity - existing.loaned);
        if (existing.name == null) existing.name = oStr(o.name);
        if (existing.type == null) existing.type = oStr(o.type);
        if (units) existing.units = [...existing.units ?? [], ...units];
      } else {
        byId.set(id, {
          category,
          id,
          name: oStr(o.name),
          type: oStr(o.type),
          quantity: amount,
          available: Math.max(0, amount - loaned),
          loaned,
          ...units ? { units } : {}
        });
      }
    }
    const meta = asObject(root._metadata);
    const links = asObject(meta.links);
    return { items: [...byId.values()], next: oStr(links.next) };
  }
  function parseUnits(o) {
    const uids = (Array.isArray(o.uids) ? o.uids : []).map((u) => toNum(u) ?? 0).filter((u) => u > 0);
    const l = o.loaned != null && typeof o.loaned === "object" ? asObject(o.loaned) : null;
    const loanedTo = l ? { id: toNum(l.id) ?? 0, name: oStr(l.name) } : null;
    return uids.map((uid) => ({ uid, loanedTo, stackSize: uids.length }));
  }
  function mergeItems(pages) {
    const byId = /* @__PURE__ */ new Map();
    for (const page of pages) {
      for (const it of page) {
        const cur = byId.get(it.id);
        if (!cur) {
          byId.set(it.id, { ...it, ...it.units ? { units: [...it.units] } : {} });
          continue;
        }
        if (it.units) cur.units = [...cur.units ?? [], ...it.units];
        cur.quantity += it.quantity;
        cur.loaned += it.loaned;
        cur.available = Math.max(0, cur.quantity - cur.loaned);
        cur.name ??= it.name;
        cur.type ??= it.type;
      }
    }
    return [...byId.values()];
  }

  // ../../web/src/api/tornOcParse.ts
  var OC_FINISHED = /* @__PURE__ */ new Set(["successful", "expired", "failure", "completed"]);
  function parseItemRequirement(raw) {
    const req2 = asObject(raw);
    const id = oNum(req2.id);
    if (id == null || id <= 0) return null;
    return {
      id,
      isAvailable: req2.is_available === true,
      isReusable: req2.is_reusable === true
    };
  }
  function parseOcSlot(raw) {
    const slot = asObject(raw);
    const info = asObject(slot.position_info);
    const user = asObject(slot.user);
    const rawUserId = oNum(user.id) ?? oNum(slot.user_id);
    return {
      position: oStr(info.label) ?? oStr(slot.position),
      userId: rawUserId != null && rawUserId > 0 ? rawUserId : null,
      progress: oNum(user.progress),
      passRate: oNum(slot.checkpoint_pass_rate),
      itemRequirement: parseItemRequirement(slot.item_requirement)
    };
  }
  function parseFactionOcData(raw) {
    const rawCrimes = Array.isArray(raw.crimes) ? raw.crimes : Array.isArray(raw.organizedCrimes) ? raw.organizedCrimes : Array.isArray(raw.organizedcrimes) ? raw.organizedcrimes : [];
    const crimes = [];
    const byMember = /* @__PURE__ */ new Map();
    for (const c of rawCrimes) {
      const crime = asObject(c);
      if (OC_FINISHED.has((oStr(crime.status) ?? "").toLowerCase())) continue;
      const oc = {
        id: oNum(crime.id),
        name: oStr(crime.name),
        difficulty: oNum(crime.difficulty),
        status: oStr(crime.status),
        readyAt: oNum(crime.ready_at),
        expiredAt: oNum(crime.expired_at),
        slots: (Array.isArray(crime.slots) ? crime.slots : []).map(parseOcSlot)
      };
      crimes.push(oc);
      for (const slot of oc.slots) {
        if (slot.userId != null && slot.userId > 0) byMember.set(slot.userId, oc);
      }
    }
    return { crimes, byMember, unreadable: false };
  }

  // ../../web/src/features/faction/ocReference.ts
  function ocNameKey(name) {
    return name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }
  var I = {
    lockpicks: { id: 1203, name: "Lockpicks", type: "Tool" },
    jemmy: { id: 568, name: "Jemmy", type: "Tool" },
    net: { id: 1362, name: "Net", type: "Tool" },
    cassock: { id: 1313, name: "Cassock", type: "Tool" },
    policeBadge: { id: 1350, name: "Police Badge", type: "Tool" },
    dslrCamera: { id: 1383, name: "DSLR Camera", type: "Tool" },
    rfDetector: { id: 1380, name: "RF Detector", type: "Tool" },
    constructionHelmet: { id: 643, name: "Construction Helmet", type: "Defensive" },
    binoculars: { id: 1258, name: "Binoculars", type: "Other" },
    billfold: { id: 1080, name: "Billfold", type: "Supply Pack" },
    wireCutters: { id: 981, name: "Wire Cutters", type: "Tool" },
    boltCutters: { id: 159, name: "Bolt Cutters", type: "Tool" },
    dentalMirror: { id: 1284, name: "Dental Mirror", type: "Tool" },
    wirelessDongle: { id: 579, name: "Wireless Dongle", type: "Enhancer" },
    ladder: { id: 980, name: "Ladder", type: "Tool" },
    angleGrinder: { id: 1509, name: "Angle Grinder", type: "Tool" },
    handDrill: { id: 1331, name: "Hand Drill", type: "Tool" },
    cigarCutter: { id: 1223, name: "Cigar Cutter", type: "Tool" },
    carBattery: { id: 884, name: "Car Battery", type: "Tool" },
    cutThroatRazor: { id: 567, name: "Cut-Throat Razor", type: "Enhancer" },
    shavingFoam: { id: 1217, name: "Shaving Foam", type: "Material" },
    dogTreats: { id: 1361, name: "Dog Treats", type: "Material" },
    cellPhone: { id: 1096, name: "Cell Phone", type: "Material" },
    idBadge: { id: 1381, name: "ID Badge", type: "Material" },
    atmKey: { id: 1379, name: "ATM Key", type: "Tool" },
    gasoline: { id: 172, name: "Gasoline", type: "Material" },
    pcp: { id: 201, name: "PCP", type: "Drug" },
    blankCasinoChips: { id: 327, name: "Blank Casino Chips", type: "Material" },
    zipTies: { id: 1429, name: "Zip Ties", type: "Material" },
    polymorphicVirus: { id: 70, name: "Polymorphic Virus", type: "Tool" },
    sprayPaintBlack: { id: 856, name: "Spray Paint : Black", type: "Material" },
    chloroform: { id: 576, name: "Chloroform", type: "Enhancer" },
    c4Explosive: { id: 190, name: "C4 Explosive", type: "Material" },
    flashGrenade: { id: 222, name: "Flash Grenade", type: "Temporary" },
    thermite: { id: 1461, name: "Thermite", type: "Material" },
    ipecacSyrup: { id: 1363, name: "Ipecac Syrup", type: "Medical" },
    tunnelingVirus: { id: 71, name: "Tunneling Virus", type: "Tool" },
    coreDrill: { id: 1431, name: "Core Drill", type: "Tool" },
    shapedCharge: { id: 1430, name: "Shaped Charge", type: "Material" },
    firewalkVirus: { id: 103, name: "Firewalk Virus", type: "Tool" },
    smokeGrenade: { id: 226, name: "Smoke Grenade", type: "Temporary" },
    stealthVirus: { id: 73, name: "Stealth Virus", type: "Tool" },
    razorWire: { id: 1259, name: "Razor Wire", type: "Material" },
    floorCleaner: { id: 1277, name: "Floor Cleaner", type: "Material" }
  };
  var req = (item, qty = 1) => ({ ...item, qty });
  var OC_CRIME_REFERENCE = [
    { level: 1, name: "First Aid and Abet", days: 3, people: 3, tools: [req(I.lockpicks)], materials: [req(I.shavingFoam)] },
    { level: 1, name: "Mob Mentality", days: 4, people: 4, tools: [req(I.jemmy, 2)], materials: [] },
    { level: 1, name: "Pet Project", days: 3, people: 3, tools: [req(I.net), req(I.lockpicks)], materials: [req(I.dogTreats)] },
    { level: 2, name: "Thou Shalt Not Steal", days: 3, people: 3, tools: [req(I.lockpicks), req(I.cassock)], materials: [req(I.cellPhone)] },
    { level: 2, name: "Cash Me if You Can", days: 3, people: 3, tools: [], materials: [req(I.idBadge), req(I.atmKey)] },
    { level: 2, name: "Best of the Lot", days: 4, people: 4, tools: [req(I.lockpicks), req(I.policeBadge)], materials: [] },
    { level: 3, name: "Smoke and Wing Mirrors", days: 4, people: 4, tools: [req(I.dslrCamera), req(I.rfDetector)], materials: [] },
    { level: 3, name: "Market Forces", days: 5, people: 5, tools: [], materials: [req(I.gasoline)] },
    { level: 3, name: "Gaslight the Way", days: 6, people: 6, tools: [req(I.constructionHelmet, 3)], materials: [req(I.idBadge, 3)] },
    { level: 4, name: "Snow Blind", days: 4, people: 4, tools: [], materials: [req(I.pcp)] },
    { level: 4, name: "Plucking the Lotus Petal", days: 4, people: 4, tools: [], materials: [req(I.blankCasinoChips)] },
    { level: 4, name: "Stage Fright", days: 6, people: 6, tools: [req(I.binoculars)], materials: [] },
    { level: 5, name: "Guardian Ángels", days: 3, people: 3, tools: [], materials: [req(I.handDrill)] },
    { level: 5, name: "Honey Trap", days: 3, people: 3, tools: [req(I.billfold, 2)], materials: [] },
    { level: 5, name: "Counter Offer", days: 5, people: 5, tools: [req(I.wireCutters), req(I.lockpicks)], materials: [req(I.zipTies, 2), req(I.polymorphicVirus)] },
    { level: 5, name: "No Reserve", days: 3, people: 3, tools: [req(I.boltCutters)], materials: [req(I.sprayPaintBlack), req(I.chloroform)] },
    { level: 6, name: "Bidding War", days: 6, people: 6, tools: [req(I.jemmy), req(I.dentalMirror)], materials: [req(I.c4Explosive, 2), req(I.flashGrenade)] },
    { level: 6, name: "Leave No Trace", days: 3, people: 3, tools: [req(I.policeBadge, 2)], materials: [] },
    { level: 6, name: "Dish It Out", days: 5, people: 5, tools: [req(I.boltCutters), req(I.wireCutters)], materials: [req(I.thermite, 2), req(I.ipecacSyrup)] },
    { level: 6, name: "Sneaky Git Grab", days: 4, people: 4, tools: [req(I.wirelessDongle)], materials: [req(I.tunnelingVirus)] },
    { level: 7, name: "Blast from the Past", days: 6, people: 6, tools: [], materials: [req(I.coreDrill), req(I.zipTies), req(I.shapedCharge), req(I.firewalkVirus)] },
    { level: 7, name: "Window of Opportunity", days: 5, people: 5, tools: [req(I.wireCutters), req(I.ladder, 2), req(I.angleGrinder, 2)], materials: [req(I.razorWire, 2), req(I.floorCleaner, 2)] },
    { level: 8, name: "Break the Bank", days: 6, people: 6, tools: [req(I.handDrill, 5)], materials: [req(I.zipTies)] },
    { level: 8, name: "Stacking the Deck", days: 4, people: 4, tools: [req(I.jemmy)], materials: [req(I.smokeGrenade), req(I.idBadge), req(I.stealthVirus)] },
    { level: 8, name: "Manifest Cruelty", days: 4, people: 4, tools: [req(I.cigarCutter), req(I.carBattery)], materials: [req(I.zipTies), req(I.stealthVirus)] },
    { level: 9, name: "Ace in the Hole", days: 5, people: 5, tools: [], materials: [req(I.idBadge)] },
    { level: 9, name: "Gone Fission", days: 5, people: 5, tools: [req(I.dslrCamera), req(I.cutThroatRazor)], materials: [req(I.zipTies), req(I.thermite), req(I.c4Explosive)] }
  ];
  var OC_ITEM_NAMES = new Set(
    OC_CRIME_REFERENCE.flatMap((c) => [...c.tools, ...c.materials]).map((i) => i.name.trim().toLowerCase())
  );
  var OC_REFERENCE_ITEM_IDS = [
    ...new Set(OC_CRIME_REFERENCE.flatMap((c) => [...c.tools, ...c.materials]).map((i) => i.id))
  ];
  var OC_ITEM_CATALOG = (() => {
    const m = /* @__PURE__ */ new Map();
    for (const c of OC_CRIME_REFERENCE) {
      for (const it of [...c.tools, ...c.materials]) {
        if (!m.has(it.id)) m.set(it.id, { name: it.name, type: it.type });
      }
    }
    return m;
  })();

  // ../../web/src/features/faction/armoryLowStock.ts
  var norm = (s) => s.trim().toLowerCase();
  function evaluateLowStock(items, rules) {
    const byName = /* @__PURE__ */ new Map();
    const byCategory = /* @__PURE__ */ new Map();
    let ocItemsRule = null;
    for (const rule of rules) {
      if (rule.scope === "item" && rule.item_name) {
        byName.set(norm(rule.item_name), rule);
      } else if (rule.scope === "category" && rule.category) {
        if (rule.category === "oc-items") ocItemsRule = rule;
        else byCategory.set(rule.category, rule);
      }
    }
    const flagged = [];
    for (const item of items) {
      if (item.quantity <= 0) continue;
      const nameKey = item.name ? norm(item.name) : null;
      const rule = (nameKey ? byName.get(nameKey) : void 0) ?? (nameKey && ocItemsRule && OC_ITEM_NAMES.has(nameKey) ? ocItemsRule : void 0) ?? byCategory.get(item.category);
      if (!rule) continue;
      if (item.available < rule.threshold) {
        flagged.push({ item, threshold: rule.threshold, rule });
      }
    }
    flagged.sort((a, b) => a.item.available - b.item.available || b.item.quantity - a.item.quantity);
    return flagged;
  }

  // ../../web/src/features/faction/armoryBriefing.ts
  var CONSUMABLE = /* @__PURE__ */ new Set([
    "drugs",
    "medical",
    "boosters",
    "consumables",
    "temporary"
  ]);
  var LOW_AVAILABLE = 25;
  function armoryBriefing(items, lowAvailable = LOW_AVAILABLE, rules = []) {
    const fullyLoaned = items.filter((i) => !CONSUMABLE.has(i.category) && i.quantity > 0 && i.available === 0).sort((a, b) => b.quantity - a.quantity);
    if (rules.length > 0) {
      const low2 = evaluateLowStock(items, rules).map((f) => f.item);
      return { low: low2, fullyLoaned, usingRules: true };
    }
    const low = items.filter((i) => CONSUMABLE.has(i.category) && i.quantity > 0 && i.available <= lowAvailable).sort((a, b) => a.available - b.available || b.quantity - a.quantity);
    return { low, fullyLoaned, usingRules: false };
  }

  // ../../web/src/features/faction/command/commandFlagsRollup.ts
  function tierFor(opts) {
    if (opts.severe || opts.repeatOffender || opts.issueCount >= 3) return "critical";
    if (opts.issueCount === 2) return "warning";
    return "minor";
  }

  // ../../web/src/features/faction/yataModel.ts
  var YATA_STORED_FRESH_MS = 24 * 60 * 60 * 1e3;
  var YATA_REPORT_EVERY_MS = 55 * 60 * 1e3;

  // ../../web/src/features/faction/leadership/requirementsModel.ts
  var REQUIREMENT_KINDS = ["login", "oc", "chain_event", "energy", "war", "shift_no_show", "yata", "overseer", "discord", "ffscouter"];
  var KIND_SET = new Set(REQUIREMENT_KINDS);
  var OUTSIDE_FLAG_TYPES = /* @__PURE__ */ new Set(["missing_yata", "not_on_overseer", "not_in_discord", "ffscouter_missing"]);
  function isOutsideFlag(type) {
    return OUTSIDE_FLAG_TYPES.has(type);
  }
  var REQUIREMENT_MAX = REQUIREMENT_KINDS.length;

  // ../../web/src/features/faction/command/highlightsModel.ts
  var RECRUIT_FLAG = "onboarding_overdue";
  function isInTornFlag(flag2) {
    return !isOutsideFlag(flag2.type) && flag2.type !== RECRUIT_FLAG;
  }
  function splitHighlightFlags(rows, recruitIds) {
    const critical = [];
    const inTorn = [];
    const outside = [];
    for (const row of rows) {
      const { id, name, lastActionTs } = row.score;
      const mine = row.selectable.filter(isInTornFlag);
      const t = tierFor({ severe: false, repeatOffender: row.isRepeatOffender, issueCount: mine.length });
      const tier = t === "minor" ? null : t;
      for (const flag2 of mine) {
        const line = {
          id,
          name,
          flag: flag2,
          lastLoginTs: lastActionTs,
          back: flag2.type === "req_login" && flag2.overAt != null,
          tier
        };
        if (flag2.timing?.critical) critical.push(line);
        else inTorn.push(line);
      }
      const out = row.selectable.filter((f) => isOutsideFlag(f.type));
      if (out.length > 0 && !recruitIds.has(id)) {
        const of = (type) => out.find((f) => f.type === type) ?? null;
        outside.push({
          id,
          name,
          yata: of("missing_yata"),
          overseer: of("not_on_overseer"),
          discord: of("not_in_discord"),
          ffscouter: of("ffscouter_missing"),
          flags: out
        });
      }
    }
    const byName = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    const TIER = { critical: 0, warning: 1 };
    const rank = (l) => l.tier ? TIER[l.tier] : 2;
    const due = (l) => l.flag.timing?.excusesAtMs ?? Number.POSITIVE_INFINITY;
    critical.sort((a, b) => a.flag.timing.sinceMs - b.flag.timing.sinceMs || byName(a, b));
    inTorn.sort((a, b) => rank(a) - rank(b) || (a.tier ? byName(a, b) : 0) || compare(due(a), due(b)) || byName(a, b));
    outside.sort((a, b) => b.flags.length - a.flags.length || byName(a, b));
    return { critical, inTorn, outside };
  }
  function compare(a, b) {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  var SHORT = {
    req_login: "no login",
    req_oc: "no OC",
    low_energy: "low energy",
    req_chain_event: "missed a chain event",
    req_war: "low war hits",
    chain_watch_no_shows: "missed a watch shift",
    below_chain_min: "below the chain minimum"
  };
  var OTHER = "inactive or low engagement";
  function inTornSummary(lines) {
    const counts = /* @__PURE__ */ new Map();
    let away = 0;
    let back = 0;
    for (const l of lines) {
      if (l.flag.type === "req_login") {
        away++;
        if (l.back) back++;
        continue;
      }
      const label = SHORT[l.flag.type] ?? OTHER;
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    if (away > 0) {
      counts.set(back === 0 ? "no login" : back === away ? "no login, back since" : `no login (${back} back since)`, away);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([label, n]) => `${n} ${label}`).join(" · ");
  }
  var OUTSIDE_LABEL = { overseer: "Overseer", yata: "Yata", discord: "Discord", ffscouter: "FFScouter" };
  function outsideCounts(lines) {
    return ["overseer", "yata", "discord", "ffscouter"].map((key) => ({ key, count: lines.filter((l) => l[key]).length })).filter((c) => c.count > 0);
  }
  function outsideSummary(lines) {
    return outsideCounts(lines).map((c) => `${c.count} ${OUTSIDE_LABEL[c.key]}`).join(" · ");
  }
  function outsideCell(flag2) {
    if (!flag2) return "Done";
    if (flag2.type === "not_on_overseer") return flag2.label.startsWith("Signed out") ? "Signed out" : "Never signed in";
    if (flag2.type === "not_in_discord") return flag2.label.startsWith("Not verified") ? "Not verified" : "Not in the server";
    if (flag2.type === "ffscouter_missing") return flag2.label.endsWith("disconnected") ? "Disconnected" : "Not connected";
    if (flag2.label.startsWith("Stopped")) return "Stopped sharing";
    return flag2.label.startsWith("Missing") ? flag2.label : "Not enrolled";
  }

  // ../../web/src/features/faction/command/signalModel.ts
  var TONE_OF = { blocked: "red", ready: "green", other: "muted" };
  function worstTone(signals) {
    const tones = signals.filter((s) => s.count > 0 && s.inStrip !== false).map((s) => TONE_OF[s.tone] ?? "amber");
    return tones.includes("red") ? "red" : tones.includes("amber") ? "amber" : tones[0] ?? "muted";
  }
  function signalSummary(signals) {
    return signals.filter((s) => s.count > 0 && s.inStrip !== false).map((s) => `${s.count} ${s.label}`).join(" · ");
  }
  function signalTotal(signals) {
    return signals.filter((s) => s.inStrip !== false).reduce((n, s) => n + s.count, 0);
  }

  // ../../web/src/features/faction/memberReadiness.ts
  function isHomebound(stateDescription) {
    const d = (stateDescription ?? "").toLowerCase();
    return /return/.test(d) || /to torn/.test(d);
  }
  function destinationFrom(stateDescription) {
    const d = (stateDescription ?? "").trim();
    const isTorn = (s) => /^torn$/i.test(s.trim());
    const fromTo = d.match(/from\s+(.+?)\s+to\s+(.+?)\.?$/i);
    if (fromTo) {
      const [, origin, dest] = fromTo;
      return (isTorn(origin) ? dest : origin).trim();
    }
    const from = d.match(/from\s+(.+?)\.?$/i);
    if (from && !isTorn(from[1])) return from[1].trim();
    const to = d.match(/to\s+(.+?)\.?$/i);
    if (to && !isTorn(to[1])) return to[1].trim();
    const inC = d.match(/^in\s+(.+?)\.?$/i);
    if (inC) return inC[1].trim();
    return null;
  }
  function memberReadiness(m) {
    const state = (m.state ?? "").toLowerCase();
    if (!state || state === "okay") {
      return base({ label: "Ready", tone: "ready", category: "ready", available: true });
    }
    if (state === "hospital") {
      const secs = m.stateUntil ? m.stateUntil - Math.floor(Date.now() / 1e3) : 0;
      return base({
        label: secs > 0 ? `Hospital (${formatDuration2(secs)})` : "Hospital",
        tone: "hospital",
        category: "hospital",
        releaseAt: m.stateUntil ?? null,
        detail: m.stateDescription ?? void 0
      });
    }
    if (state === "traveling") {
      const homebound = isHomebound(m.stateDescription);
      const dest = destinationFrom(m.stateDescription);
      const secs = m.stateUntil ? m.stateUntil - Math.floor(Date.now() / 1e3) : 0;
      const eta = secs > 0 ? formatDuration2(secs) : null;
      if (homebound) {
        return base({
          label: eta ? `Returning · ${eta}` : "Returning",
          tone: "away",
          category: "traveling",
          homebound: true,
          country: dest,
          detail: dest ? `Returning to Torn from ${dest}` : "Returning to Torn"
        });
      }
      return base({
        label: dest ? `Traveling · ${dest}` : "Traveling",
        tone: "away",
        category: "traveling",
        country: dest,
        detail: eta ? `Landing abroad in ${eta}` : dest ? `Traveling to ${dest}` : "Traveling abroad"
      });
    }
    if (state === "abroad") {
      const dest = destinationFrom(m.stateDescription);
      return base({
        label: dest ? `Abroad · ${dest}` : "Abroad",
        tone: "away",
        category: "abroad",
        country: dest,
        detail: dest ? `In ${dest}` : void 0
      });
    }
    if (state === "jail") {
      const secs = m.stateUntil ? m.stateUntil - Math.floor(Date.now() / 1e3) : 0;
      return base({
        label: secs > 0 ? `Jail (${formatDuration2(secs)})` : "Jail",
        tone: "jail",
        category: "jail",
        releaseAt: m.stateUntil ?? null,
        detail: m.stateDescription ?? void 0
      });
    }
    return base({ label: m.state, tone: "other", category: "other" });
  }
  function base(p) {
    return {
      available: false,
      releaseAt: null,
      homebound: false,
      ...p
    };
  }

  // ../../web/src/features/settings/thresholdsModel.ts
  var OC_TIER_LEVELS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  var OC_TIER_KEYS = OC_TIER_LEVELS.flatMap(
    (n) => [`ocTier${n}High`, `ocTier${n}Low`, `ocTier${n}Off`]
  );
  var OC_KEEP_KEYS = OC_TIER_LEVELS.map((n) => `ocKeep${n}`);
  var BASE_DEFAULTS = {
    inactiveDays: 7,
    expiringHours: 24,
    armoryLow: 25,
    ocPassRate: 50,
    ocInactiveDays: 14,
    ocWeightBreak: 11,
    ocCprHigh: 65,
    ocCprLow: 60,
    warReserveOnAttack: 0,
    warReservationsPerMember: 1,
    warMemberTeamView: 1,
    warHoldSeconds: 60,
    officerAlerts: 0,
    respectGoal: 0,
    ocCprMode: 0,
    ocPassRateOff: 0,
    ocInactiveOff: 0
  };
  var DEFAULT_THRESHOLDS = {
    ...BASE_DEFAULTS,
    ...Object.fromEntries([...OC_TIER_KEYS, ...OC_KEEP_KEYS].map((k) => [k, 0]))
  };
  var BASE_AREAS = {
    inactiveDays: "members",
    expiringHours: "recruiting",
    armoryLow: "armory",
    ocPassRate: "oc",
    ocInactiveDays: "oc",
    ocWeightBreak: "oc",
    ocCprHigh: "oc",
    ocCprLow: "oc",
    warReserveOnAttack: "war",
    warReservationsPerMember: "war",
    warMemberTeamView: "war",
    warHoldSeconds: "war",
    officerAlerts: "command",
    respectGoal: "command",
    ocCprMode: "oc",
    ocPassRateOff: "oc",
    ocInactiveOff: "oc"
  };
  var THRESHOLD_AREAS = {
    ...BASE_AREAS,
    ...Object.fromEntries([...OC_TIER_KEYS, ...OC_KEEP_KEYS].map((k) => [k, "oc"]))
  };
  function posNum(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
  }
  function flag(value) {
    return value === 1 ? 1 : 0;
  }
  function teamView(value) {
    return value === 0 || value === 1 || value === 2 ? value : DEFAULT_THRESHOLDS.warMemberTeamView;
  }
  function tierCpr(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100 ? value : 0;
  }
  function readKey(key, value) {
    if (key === "warReserveOnAttack" || key === "officerAlerts" || key === "ocCprMode") return flag(value);
    if (key === "ocPassRateOff" || key === "ocInactiveOff") return flag(value);
    if (/^ocTier\d+Off$/.test(key) || /^ocKeep\d+$/.test(key)) return flag(value);
    if (/^ocTier\d+(High|Low)$/.test(key)) return tierCpr(value);
    if (key === "warMemberTeamView") return teamView(value);
    if (key === "respectGoal") return posNum(value, 0);
    if (key === "warHoldSeconds") return value === 90 ? 90 : DEFAULT_THRESHOLDS.warHoldSeconds;
    return posNum(value, DEFAULT_THRESHOLDS[key]);
  }
  function thresholdsFromAreaRows(rows) {
    const next = { ...DEFAULT_THRESHOLDS };
    for (const row of rows) {
      if (!row || typeof row.settings !== "object" || row.settings == null) continue;
      for (const key of Object.keys(THRESHOLD_AREAS)) {
        if (THRESHOLD_AREAS[key] !== row.area) continue;
        next[key] = readKey(key, row.settings[key]);
      }
    }
    return next;
  }

  // ../../web/src/features/faction/ocCprRule.ts
  function isTieredMode(t) {
    return t.ocCprMode === 1;
  }
  function asTierLevel(level) {
    return typeof level === "number" && OC_TIER_LEVELS.includes(level) ? level : null;
  }
  function tierKey(level, part) {
    return `ocTier${level}${part}`;
  }
  function tierBars(level, t) {
    return {
      high: t[tierKey(level, "High")] || t.ocCprHigh,
      low: t[tierKey(level, "Low")] || t.ocCprLow,
      off: t[tierKey(level, "Off")] === 1
    };
  }
  function levelBars(level, t) {
    const tier = asTierLevel(level);
    if (!isTieredMode(t) || tier == null) {
      return { high: t.ocCprHigh, low: t.ocCprLow, tiered: false, off: false };
    }
    return { ...tierBars(tier, t), tiered: true };
  }
  function requiredCpr(level, weight, t) {
    const bars2 = levelBars(level, t);
    if (bars2.off) return null;
    const heavy = weight > t.ocWeightBreak;
    return {
      required: heavy ? bars2.high : bars2.low,
      rule: bars2.tiered ? `T${level} ${heavy ? "heavy" : "light"}-role rule` : null
    };
  }

  // ../../web/src/features/faction/ocFlags.ts
  var DAY_SECS = 86400;
  function lowPassRateFlags(crimes, threshold) {
    if (!(threshold > 0)) return [];
    const out = [];
    for (const c of crimes) {
      for (const s of c.slots) {
        if (s.userId != null && s.userId > 0 && s.passRate != null && s.passRate < threshold) {
          out.push({
            userId: s.userId,
            crime: c.name ?? "Organized crime",
            crimeId: c.id ?? null,
            passRate: s.passRate
          });
        }
      }
    }
    return out;
  }
  function ocInactiveFlags(career, days, now, activeOcMembers) {
    if (!(days > 0)) return [];
    const cutoff = now - days * DAY_SECS;
    return career.filter(
      (r) => r.inRoster && !activeOcMembers?.has(r.playerId) && (r.lastCrimeAt == null || r.lastCrimeAt < cutoff)
    ).map((r) => ({
      playerId: r.playerId,
      name: r.name,
      lastCrimeAt: r.lastCrimeAt,
      daysSince: r.lastCrimeAt == null ? null : Math.floor((now - r.lastCrimeAt) / DAY_SECS)
    }));
  }
  function distinctFlaggedMembers(flags) {
    return new Set(flags.map((f) => f.userId)).size;
  }
  function cprBelowWeightFlags(crimes, weightOf, opts) {
    const ruleFor = typeof opts === "function" ? opts : (_level, weight) => ({ required: weight > opts.breakpoint ? opts.high : opts.low, rule: null });
    const out = [];
    for (const c of crimes) {
      for (const s of c.slots) {
        if (s.userId == null || s.userId <= 0 || s.passRate == null) continue;
        const weight = weightOf(c.name, s.position);
        if (weight == null) continue;
        const need = ruleFor(c.difficulty ?? null, weight);
        if (need == null) continue;
        const required = need.required;
        if (s.passRate < required) {
          out.push({
            ...need.rule ? { rule: need.rule } : {},
            userId: s.userId,
            crime: c.name ?? "Organized crime",
            crimeId: c.id ?? null,
            position: s.position ?? "",
            cpr: s.passRate,
            weight,
            required
          });
        }
      }
    }
    return out;
  }

  // ../../web/src/features/faction/ocSummary.ts
  function expiringSoonList(withReadiness, now, expiringHours) {
    return expiringSoonFrom(
      withReadiness.map((x) => ({ crime: x.crime, open: x.r.openSlots })),
      now,
      expiringHours
    );
  }
  function expiringSoonFrom(entries, now, expiringHours) {
    const expirySoon = expiringHours * 3600;
    return entries.filter(
      (x) => x.open > 0 && x.crime.expiredAt != null && x.crime.expiredAt > now && x.crime.expiredAt - now <= expirySoon
    ).map((x) => ({
      key: String(x.crime.id ?? x.crime.name ?? ""),
      crimeId: x.crime.id ?? null,
      crime: x.crime.name ?? "Organized crime",
      level: x.crime.difficulty,
      open: x.open,
      inSecs: x.crime.expiredAt - now
    })).sort((a, b) => a.inSecs - b.inSecs);
  }
  function atRiskList(withReadiness) {
    return withReadiness.flatMap(
      (x) => x.r.predicted.filter((b) => b.reason !== "missing item").map((b) => ({
        key: `${x.crime.id ?? x.crime.name}-${b.userId}`,
        userId: b.userId,
        member: b.name,
        reason: b.reason,
        crime: x.crime.name ?? "Organized crime",
        crimeId: x.crime.id ?? null
      }))
    );
  }

  // ../../web/src/features/faction/ocPlannerModel.ts
  function ocPassRateFloor(t) {
    return t.ocPassRateOff === 1 ? 0 : t.ocPassRate;
  }
  function ocInactiveWindow(t) {
    return t.ocInactiveOff === 1 ? 0 : t.ocInactiveDays;
  }

  // ../../supabase/functions/_shared/flightTimes.ts
  var FLIGHT_COUNTRIES_BASE = {
    mex: { name: "Mexico", flightMinutes: 18, flightTimes: { standard: 26, airstrip: 18, private: 13, business: 8 }, flagCode: "MX" },
    cay: { name: "Cayman Islands", flightMinutes: 25, flightTimes: { standard: 35, airstrip: 25, private: 18, business: 11 }, flagCode: "KY" },
    can: { name: "Canada", flightMinutes: 29, flightTimes: { standard: 41, airstrip: 29, private: 20, business: 12 }, flagCode: "CA" },
    haw: { name: "Hawaii", flightMinutes: 94, flightTimes: { standard: 134, airstrip: 94, private: 67, business: 40 }, flagCode: "US" },
    uni: { name: "United Kingdom", flightMinutes: 111, flightTimes: { standard: 159, airstrip: 111, private: 80, business: 48 }, flagCode: "GB" },
    arg: { name: "Argentina", flightMinutes: 117, flightTimes: { standard: 167, airstrip: 117, private: 83, business: 50 }, flagCode: "AR" },
    swi: { name: "Switzerland", flightMinutes: 123, flightTimes: { standard: 175, airstrip: 123, private: 88, business: 53 }, flagCode: "CH" },
    jap: { name: "Japan", flightMinutes: 158, flightTimes: { standard: 225, airstrip: 158, private: 113, business: 68 }, flagCode: "JP" },
    chi: { name: "China", flightMinutes: 169, flightTimes: { standard: 242, airstrip: 169, private: 121, business: 72 }, flagCode: "CN" },
    uae: { name: "UAE", flightMinutes: 190, flightTimes: { standard: 271, airstrip: 190, private: 136, business: 81 }, flagCode: "AE" },
    sou: { name: "South Africa", flightMinutes: 208, flightTimes: { standard: 297, airstrip: 208, private: 149, business: 89 }, flagCode: "ZA" }
  };
  var FLIGHT_TIME_FACTOR = 1 - 0.0526;
  var cutMinutes = (m) => Math.round(m * FLIGHT_TIME_FACTOR);
  var COUNTRY_NAMES = Object.fromEntries(
    Object.entries(FLIGHT_COUNTRIES_BASE).map(([code, c]) => [code, c.name])
  );

  // ../../web/src/api/travel.ts
  var FLIGHT_MINUTES = Object.fromEntries(
    Object.entries(FLIGHT_COUNTRIES_BASE).map(([code, c]) => [code, c.flightTimes])
  );
  var NAME_TO_CODE = Object.fromEntries(
    Object.entries(COUNTRY_NAMES).map(([code, name]) => [name.toLowerCase(), code])
  );
  function countryCodeFor(country) {
    if (!country) return null;
    const k = country.trim().toLowerCase();
    if (k in FLIGHT_MINUTES) return k;
    return NAME_TO_CODE[k] ?? null;
  }
  function flightLegSeconds(country, method = "standard") {
    const code = countryCodeFor(country);
    if (!code) return null;
    return Math.round(FLIGHT_MINUTES[code][method] * 60 * FLIGHT_TIME_FACTOR);
  }
  var FLIGHT_COUNTRIES = Object.entries(FLIGHT_MINUTES).map(([code, t]) => ({
    code,
    name: COUNTRY_NAMES[code] ?? code.toUpperCase(),
    standard: cutMinutes(t.standard),
    airstrip: cutMinutes(t.airstrip),
    private: cutMinutes(t.private),
    business: cutMinutes(t.business)
  })).sort((a, b) => a.standard - b.standard);

  // ../../web/src/features/faction/ocReadiness.ts
  function predictSlot(info, readyAt, complete, now) {
    const r = info.readiness;
    const neutral = r ? { label: r.label, tone: r.tone, blocking: false, kind: null } : { label: "—", tone: "other", blocking: false, kind: null };
    if (!r) return neutral;
    if (r.available) return neutral;
    if (complete) return { label: r.label, tone: r.tone, blocking: true, kind: "now" };
    if (r.category === "hospital" || r.category === "jail") {
      if (r.releaseAt == null || readyAt == null) return neutral;
      if (r.releaseAt <= readyAt) {
        const secs = r.releaseAt - now;
        return { label: secs > 0 ? `Out in ${formatDuration2(secs)}` : "Out", tone: "ready", blocking: false, kind: null };
      }
      return { label: `Out ${formatDuration2(r.releaseAt - readyAt)} late`, tone: "atrisk", blocking: true, kind: "predicted" };
    }
    const t = info.travel;
    let eta = null;
    if (t) {
      if (r.category === "traveling" && t.inFlight && t.landingAt != null) {
        eta = r.homebound ? t.landingAt : t.legSecs != null ? t.landingAt + t.legSecs : null;
      } else if (r.category === "abroad" && t.recentSecs != null) {
        eta = now + t.recentSecs;
      }
    }
    if (eta == null) {
      const leg = flightLegSeconds(r.country ?? null, "standard");
      if (leg != null) {
        if (r.category === "abroad") eta = now + leg;
        else if (r.category === "traveling" && !r.homebound) eta = now + 2 * leg;
      }
    }
    if (eta == null || readyAt == null) return neutral;
    if (eta <= readyAt) {
      if (r.category === "traveling" && r.homebound) {
        const secs = eta - now;
        return { label: secs > 0 ? `Lands in ${formatDuration2(secs)}` : "Landing", tone: "ready", blocking: false, kind: null };
      }
      return neutral;
    }
    return { label: `Back ${formatDuration2(eta - readyAt)} late`, tone: "atrisk", blocking: true, kind: "predicted" };
  }
  function ocReadiness(crime, memberOf, now = Math.floor(Date.now() / 1e3)) {
    const filled = crime.slots.filter((s) => s.userId != null);
    const openSlots = crime.slots.length - filled.length;
    const complete = crime.slots.length > 0 && openSlots === 0 && filled.every((s) => (s.progress ?? 0) >= 100);
    const readyIn = crime.readyAt != null && crime.readyAt > now ? crime.readyAt - now : null;
    const nowBlockers = [];
    const predicted = [];
    if (openSlots === 0) {
      for (const s of filled) {
        const userId = s.userId;
        const info = memberOf(userId);
        const nowReasons = [];
        const predictedReasons = [];
        const p = predictSlot(info, crime.readyAt, complete, now);
        if (p.blocking && p.kind === "now") nowReasons.push(p.label);
        else if (p.blocking && p.kind === "predicted") predictedReasons.push(p.label);
        if (userId > 0 && s.itemRequirement && !s.itemRequirement.isAvailable) {
          (complete ? nowReasons : predictedReasons).push("missing item");
        }
        if (nowReasons.length > 0) {
          nowBlockers.push({ userId, name: info.name, reason: nowReasons.join(", "), kind: "now" });
        } else if (predictedReasons.length > 0) {
          predicted.push({ userId, name: info.name, reason: predictedReasons.join(", "), kind: "predicted" });
        }
      }
    }
    let tone;
    let label;
    if (openSlots > 0) {
      tone = "recruiting";
      label = `${openSlots} open slot${openSlots === 1 ? "" : "s"}`;
    } else if (complete && nowBlockers.length > 0) {
      tone = "blocked";
      label = nowBlockers.length === 1 ? `Held up by ${nowBlockers[0].name}` : `Held up (${nowBlockers.length})`;
    } else if (complete) {
      tone = "ready";
      label = "Ready to start";
    } else {
      tone = "planning";
      label = readyIn != null ? `Ready in ${formatDuration2(readyIn)}` : "Planning";
    }
    return { openSlots, complete, readyIn, nowBlockers, predicted, tone, label };
  }

  // ../../web/src/features/faction/ocWeights.ts
  var norm2 = ocNameKey;
  var OC_ROLE_WEIGHTS = {
    "First Aid and Abet": [
      { role: "Pickpocket", weight: 43.2 },
      { role: "Decoy", weight: 30.7 },
      { role: "Picklock", weight: 26 }
    ],
    "Mob Mentality": [
      { role: "Looter 1", weight: 34 },
      { role: "Looter 2", weight: 26.5 },
      { role: "Looter 4", weight: 21.2 },
      { role: "Looter 3", weight: 18.4 }
    ],
    "Pet Project": [
      { role: "Picklock", weight: 36.4 },
      { role: "Muscle", weight: 32.6 },
      { role: "Kidnapper", weight: 30.9 }
    ],
    "Thou Shalt Not Steal": [
      { role: "Picklock", weight: 49.7 },
      { role: "Pickpocket", weight: 37.9 },
      { role: "Thief", weight: 12.4 }
    ],
    // Torn lowercases the connective ("if") — keep it verbatim so name matching lines up.
    "Cash Me if You Can": [
      { role: "Thief 1", weight: 54.2 },
      { role: "Thief 2", weight: 28 },
      { role: "Lookout", weight: 17.8 }
    ],
    "Best of the Lot": [
      { role: "Muscle", weight: 43.7 },
      { role: "Picklock", weight: 20.7 },
      { role: "Car Thief", weight: 19.5 },
      { role: "Imitator", weight: 16.1 }
    ],
    "Smoke and Wing Mirrors": [
      { role: "Car Thief", weight: 50.9 },
      { role: "Imitator", weight: 27.1 },
      { role: "Hustler 2", weight: 13 },
      { role: "Hustler 1", weight: 9 }
    ],
    "Market Forces": [
      { role: "Enforcer", weight: 29.4 },
      { role: "Negotiator", weight: 27.2 },
      { role: "Muscle", weight: 22.5 },
      { role: "Lookout", weight: 16.4 },
      { role: "Arsonist", weight: 4.5 }
    ],
    "Gaslight the Way": [
      { role: "Imitator 3", weight: 41.3 },
      { role: "Imitator 2", weight: 27.5 },
      { role: "Looter 3", weight: 12.4 },
      { role: "Imitator 1", weight: 9.4 },
      { role: "Looter 1", weight: 9.4 },
      { role: "Looter 2", weight: 0 }
    ],
    "Snow Blind": [
      { role: "Hustler", weight: 48.4 },
      { role: "Imitator", weight: 34.6 },
      { role: "Muscle 1", weight: 8.5 },
      { role: "Muscle 2", weight: 8.5 }
    ],
    "Plucking the Lotus Petal": [
      { role: "Muscle", weight: 47.9 },
      { role: "Robber 2", weight: 23.7 },
      { role: "Hustler", weight: 14.4 },
      { role: "Robber 1", weight: 14 }
    ],
    "Stage Fright": [
      { role: "Sniper", weight: 46.3 },
      { role: "Muscle 1", weight: 20 },
      { role: "Enforcer", weight: 15.7 },
      { role: "Muscle 3", weight: 9.2 },
      { role: "Lookout", weight: 6.2 },
      { role: "Muscle 2", weight: 2.7 }
    ],
    // Torn spells it with an accent ("Ángels") — keep it verbatim so name matching lines up.
    "Guardian Ángels": [
      { role: "Hustler", weight: 42.1 },
      { role: "Engineer", weight: 30.5 },
      { role: "Enforcer", weight: 27.4 }
    ],
    "Counter Offer": [
      { role: "Robber", weight: 35.9 },
      { role: "Engineer", weight: 28.4 },
      { role: "Picklock", weight: 16.5 },
      { role: "Hacker", weight: 12.1 },
      { role: "Looter", weight: 7 }
    ],
    "No Reserve": [
      { role: "Techie", weight: 38.4 },
      { role: "Engineer", weight: 31.1 },
      { role: "Car Thief", weight: 30.5 }
    ],
    "Honey Trap": [
      { role: "Muscle 2", weight: 42.2 },
      { role: "Muscle 1", weight: 30.9 },
      { role: "Enforcer", weight: 27 }
    ],
    "Bidding War": [
      { role: "Robber 3", weight: 31.7 },
      { role: "Robber 2", weight: 22.9 },
      { role: "Bomber 2", weight: 18 },
      { role: "Driver", weight: 12.5 },
      { role: "Bomber 1", weight: 7.8 },
      { role: "Robber 1", weight: 7.1 }
    ],
    "Leave No Trace": [
      { role: "Imitator", weight: 36.9 },
      { role: "Negotiator", weight: 34.1 },
      { role: "Techie", weight: 29 }
    ],
    "Dish It Out": [
      { role: "Assassin", weight: 37.3 },
      { role: "Muscle", weight: 25.2 },
      { role: "Saboteur 1", weight: 14.6 },
      { role: "Engineer", weight: 13.9 },
      { role: "Saboteur 2", weight: 8.9 }
    ],
    "Sneaky Git Grab": [
      { role: "Pickpocket", weight: 50.8 },
      { role: "Imitator", weight: 17.5 },
      { role: "Techie", weight: 17.1 },
      { role: "Hacker", weight: 14.5 }
    ],
    "Blast from the Past": [
      { role: "Muscle", weight: 34.6 },
      { role: "Engineer", weight: 24 },
      { role: "Bomber", weight: 15.6 },
      { role: "Hacker", weight: 12.1 },
      { role: "Picklock 1", weight: 10.8 },
      { role: "Picklock 2", weight: 2.9 }
    ],
    "Window of Opportunity": [
      { role: "Looter 2", weight: 25.8 },
      { role: "Muscle 1", weight: 23.1 },
      { role: "Looter 1", weight: 19.5 },
      { role: "Muscle 2", weight: 17 },
      { role: "Engineer", weight: 14.6 }
    ],
    "Break the Bank": [
      { role: "Muscle 3", weight: 31.7 },
      { role: "Thief 2", weight: 29.1 },
      { role: "Muscle 1", weight: 13.5 },
      { role: "Robber", weight: 12.7 },
      { role: "Muscle 2", weight: 10.1 },
      { role: "Thief 1", weight: 2.9 }
    ],
    "Clinical Precision": [
      { role: "Imitator", weight: 43.3 },
      { role: "Cleaner", weight: 21.7 },
      { role: "Cat Burglar", weight: 18.9 },
      { role: "Assassin", weight: 16.1 }
    ],
    "Stacking the Deck": [
      { role: "Imitator", weight: 48.2 },
      { role: "Hacker", weight: 25.4 },
      { role: "Cat Burglar", weight: 23.4 },
      { role: "Driver", weight: 3 }
    ],
    "Manifest Cruelty": [
      { role: "Reviver", weight: 46.3 },
      { role: "Interrogator", weight: 23.5 },
      { role: "Hacker", weight: 16.3 },
      { role: "Cat Burglar", weight: 13.9 }
    ],
    "Ace in the Hole": [
      { role: "Hacker", weight: 28.3 },
      { role: "Muscle 2", weight: 24.7 },
      { role: "Imitator", weight: 21.1 },
      { role: "Muscle 1", weight: 18.3 },
      { role: "Driver", weight: 7.6 }
    ],
    "Gone Fission": [
      { role: "Hijacker", weight: 24.9 },
      { role: "Imitator", weight: 24.9 },
      { role: "Bomber", weight: 18 },
      { role: "Pickpocket", weight: 16.5 },
      { role: "Engineer", weight: 15.6 }
    ],
    "Crane Reaction": [
      { role: "Sniper", weight: 40.7 },
      { role: "Lookout", weight: 16.6 },
      { role: "Bomber", weight: 15.9 },
      { role: "Muscle 1", weight: 10.7 },
      { role: "Engineer", weight: 8.3 },
      { role: "Muscle 2", weight: 7.8 }
    ]
  };
  var INDEX = /* @__PURE__ */ new Map();
  for (const [crime, roles] of Object.entries(OC_ROLE_WEIGHTS)) {
    const m = /* @__PURE__ */ new Map();
    for (const r of roles) m.set(norm2(r.role), r.weight);
    INDEX.set(norm2(crime), m);
  }
  function roleWeight(crimeName, position) {
    if (!crimeName || !position) return null;
    const roles = INDEX.get(norm2(crimeName));
    if (!roles) return null;
    return roles.get(norm2(position)) ?? null;
  }

  // ../../web/src/features/faction/warReadinessModel.ts
  function warReadiness(members, now) {
    const c = { ready: 0, hospital: 0, away: 0, jail: 0, other: 0, total: 0, soonestOut: null };
    for (const m of members) {
      c.total++;
      const s = (m.state ?? "").toLowerCase();
      if (!s || s === "okay") c.ready++;
      else if (s === "hospital") {
        c.hospital++;
        if (m.stateUntil && m.stateUntil > now && (c.soonestOut == null || m.stateUntil < c.soonestOut)) {
          c.soonestOut = m.stateUntil;
        }
      } else if (s === "traveling" || s === "abroad") c.away++;
      else if (s === "jail") c.jail++;
      else c.other++;
    }
    return c;
  }

  // src/model/war.ts
  function factionIdFrom(basic) {
    return num(obj(obj(basic).basic).id) ?? num(obj(basic).ID) ?? null;
  }
  function rankedWar(wars, ourId) {
    const r = obj(obj(obj(wars).wars).ranked);
    const start2 = num(r.start);
    if (start2 == null) return null;
    const factions = Array.isArray(r.factions) ? r.factions.map((f) => obj(f)) : Object.entries(obj(r.factions)).map(([id, f]) => ({ id: Number(id), ...obj(f) }));
    if (factions.length < 2) return null;
    const sides = factions.map((f) => ({ id: num(f.id) ?? 0, name: str(f.name) ?? "Faction", score: num(f.score) ?? 0 }));
    const usIdx = ourId != null ? Math.max(0, sides.findIndex((s) => s.id === ourId)) : 0;
    const end = num(r.end);
    return {
      start: start2,
      end: end && end > 0 ? end : null,
      target: num(r.target),
      us: sides[usIdx],
      them: sides[usIdx === 0 ? 1 : 0],
      winner: num(r.winner)
    };
  }

  // src/model/highlights.ts
  function liveMembers(raw) {
    const root = asObject(raw);
    return asRows(root.members ?? {}).map((m) => {
      const last = asObject(m.last_action);
      const status = asObject(m.status);
      return {
        id: oNum(m.id),
        name: oStr(m.name),
        level: oNum(m.level),
        role: oStr(m.position),
        daysInFaction: oNum(m.days_in_faction),
        onlineStatus: onlineStatusOf(last),
        lastActionRelative: oStr(last.relative),
        lastActionTimestamp: oNum(last.timestamp),
        state: oStr(status.state) ?? "Okay",
        stateDescription: oStr(status.description),
        stateUntil: oNum(status.until),
        planeImageType: oStr(status.plane_image_type)
      };
    });
  }
  var list = (v) => Array.isArray(v) ? v.map(obj) : [];
  var plural = (n, one, many = `${one}s`) => n === 1 ? one : many;
  var names = (all) => all.slice(0, 3).join(", ") + (all.length > 3 ? ", …" : "");
  function lifecycleRows(server, lastSeen) {
    return list(server.flagged).map((m) => {
      const id = num(m.id) ?? 0;
      const selectable = list(m.flags).map((f) => ({
        type: String(f.type),
        label: str(f.label) ?? String(f.type),
        ...f.back === true ? { overAt: 1 } : {},
        timing: { critical: f.critical === true, startedMs: 0, sinceMs: 0, excusesAtMs: null, timesBroken: 0 }
      }));
      return {
        score: { id, name: str(m.name) ?? `#${id}`, lastActionTs: lastSeen.get(id) ?? null },
        selectable,
        isRepeatOffender: m.repeat === true
      };
    });
  }
  var flagInfo = (l) => `${l.flag.label}${l.back ? " · back since" : ""}${l.tier ? ` · ${l.tier === "critical" ? "Critical" : "Warning"}` : ""}`;
  function memberLines(server, lastSeen) {
    const recruits = list(server.recruits).map((r) => ({
      id: num(r.id) ?? 0,
      name: str(r.name) ?? "member",
      left: Array.isArray(r.left) ? r.left.map(String) : []
    }));
    const split = splitHighlightFlags(lifecycleRows(server, lastSeen), new Set(recruits.map((r) => r.id)));
    const ready = list(server.ready).map((r) => ({ id: num(r.id), name: str(r.name) ?? "member" }));
    const pending = num(server.pending_exemptions) ?? 0;
    const out = [];
    if (split.critical.length > 0) {
      const first = split.critical[0];
      out.push({
        key: "critical",
        count: split.critical.length,
        title: "Critical: inactive again",
        detail: split.critical.length === 1 ? `${first.name}, ${first.flag.label.replace(/^N/, "n")}. Stays until you decide` : `${names(split.critical.map((l) => l.name))}. They stay until you decide`,
        tone: "red",
        rows: split.critical.map((l) => ({ id: l.id, name: l.name, info: flagInfo(l) }))
      });
    }
    if (ready.length > 0) {
      out.push({
        key: "ready",
        count: ready.length,
        title: "Ready to promote",
        detail: ready.length === 1 ? "Finished everything asked of them" : "They finished everything asked of them",
        tone: "green",
        rows: ready.map((r) => ({ ...r, info: "everything done" }))
      });
    }
    if (recruits.length > 0) {
      out.push({
        key: "recruits",
        count: recruits.length,
        title: "Recruit steps unfinished",
        detail: recruits.length === 1 ? `${recruits[0].name}, ${recruits[0].left.length} ${plural(recruits[0].left.length, "step")} left` : names(recruits.map((r) => r.name)),
        tone: "amber",
        rows: recruits.map((r) => ({ id: r.id, name: r.name, info: r.left.join(", ") }))
      });
    }
    if (split.inTorn.length > 0) {
      out.push({
        key: "inTorn",
        count: split.inTorn.length,
        title: plural(split.inTorn.length, "Rule flag"),
        detail: inTornSummary(split.inTorn),
        tone: "amber",
        rows: split.inTorn.map((l) => ({ id: l.id, name: l.name, info: flagInfo(l) }))
      });
    }
    if (split.outside.length > 0) {
      out.push({
        key: "outside",
        count: split.outside.length,
        title: "Required Integrations not done",
        detail: outsideSummary(split.outside),
        tone: "blue",
        rows: split.outside.map((l) => ({
          id: l.id,
          name: l.name,
          info: ["overseer", "yata", "discord", "ffscouter"].filter((k) => l[k]).map((k) => `${OUTSIDE_LABEL[k]}: ${outsideCell(l[k]).toLowerCase()}`).join(" · ")
        }))
      });
    }
    if (pending > 0) {
      out.push({ key: "exemptions", count: pending, title: plural(pending, "Exemption request"), detail: "Waiting for leadership", tone: "amber", rows: [] });
    }
    return out;
  }
  var asSignals = (groups) => groups.map((g) => ({ ...g, rows: [] }));
  function groupLine(key, title, groups) {
    const signals = asSignals(groups);
    const count = signalTotal(signals);
    if (count === 0) return null;
    return {
      key,
      count,
      title,
      detail: signalSummary(signals),
      tone: worstTone(signals),
      rows: groups.flatMap((g) => g.rows.map((r) => ({ ...r, group: g.label })))
    };
  }
  function ocLine(i, members, server) {
    const data = parseFactionOcData(obj(i.crimes));
    if (data.unreadable) return null;
    const now = Math.floor(i.nowMs / 1e3);
    const t = thresholdsFromAreaRows(server.area_settings ?? []);
    const byId = new Map(members.filter((m) => m.id != null).map((m) => [m.id, m]));
    const nameOf = (id) => byId.get(id)?.name ?? `#${id}`;
    const exempt = new Set((Array.isArray(server.oc_exempt) ? server.oc_exempt : []).map(Number));
    const passes = (id) => !exempt.has(id);
    const memberOf = (id) => {
      const m = byId.get(id);
      return { name: nameOf(id), level: m?.level ?? null, readiness: m ? memberReadiness(m) : void 0, travel: null };
    };
    const withReadiness = data.crimes.map((crime) => ({ crime, r: ocReadiness(crime, memberOf, now) }));
    const held = withReadiness.filter((x) => x.r.tone === "blocked");
    const missing = data.crimes.flatMap((c) => c.slots.filter((s) => s.userId != null && s.userId > 0 && s.itemRequirement && !s.itemRequirement.isAvailable).map((s) => ({ id: s.userId, name: nameOf(s.userId), info: `missing an item · ${c.name ?? "Organized crime"}` })));
    const risk = atRiskList(withReadiness);
    const expiring = expiringSoonList(withReadiness, now, t.expiringHours);
    const low = lowPassRateFlags(data.crimes, ocPassRateFloor(t)).filter((f) => passes(f.userId));
    const cpr = cprBelowWeightFlags(data.crimes, roleWeight, (level, weight) => requiredCpr(level, weight, t)).filter((f) => passes(f.userId));
    const last = Array.isArray(server.last_crimes) ? new Map(list(server.last_crimes).map((r) => [num(r.player_id), num(r.last_crime_at)])) : null;
    const idle = last && last.size > 0 && members.length > 0 ? ocInactiveFlags(
      [...byId].map(([playerId, m]) => ({ playerId, name: m.name, inRoster: true, lastCrimeAt: last.get(playerId) ?? null })),
      ocInactiveWindow(t),
      now,
      new Set(data.byMember.keys())
    ).filter((f) => passes(f.playerId)) : [];
    return groupLine("oc", "OC Planner", [
      {
        key: "heldUp",
        label: "held up",
        tone: "blocked",
        count: held.length,
        rows: held.map((x) => ({
          id: null,
          name: x.crime.name ?? "Organized crime",
          info: `waiting on ${x.r.nowBlockers.map((b) => `${b.name} (${b.reason})`).join(", ") || "somebody"}`
        }))
      },
      { key: "missingItems", label: plural(missing.length, "missing item"), tone: "blocked", count: missing.length, rows: missing },
      {
        key: "atRisk",
        label: "at risk",
        tone: "atrisk",
        count: risk.length,
        rows: risk.map((r) => ({ id: r.userId, name: r.member ?? `#${r.userId}`, info: `${r.reason} · ${r.crime}` }))
      },
      {
        key: "expiringSoon",
        label: "expiring soon",
        tone: "recruiting",
        count: expiring.length,
        rows: expiring.map((e) => ({ id: null, name: e.crime, info: `${e.open} open · expires in ${formatDuration(e.inSecs)}` }))
      },
      {
        key: "lowPassRate",
        label: "below pass rate",
        tone: "atrisk",
        count: distinctFlaggedMembers(low),
        rows: low.map((f) => ({ id: f.userId, name: nameOf(f.userId), info: `${f.passRate}% · ${f.crime}` }))
      },
      {
        key: "ocInactive",
        label: "OC-inactive",
        tone: "atrisk",
        count: idle.length,
        rows: idle.map((f) => ({ id: f.playerId, name: f.name ?? `#${f.playerId}`, info: f.daysSince == null ? "never in an OC" : `${f.daysSince}d since last OC` }))
      },
      {
        key: "cprBelowWeight",
        label: "below req CPR",
        tone: "atrisk",
        count: distinctFlaggedMembers(cpr),
        rows: cpr.map((f) => ({ id: f.userId, name: nameOf(f.userId), info: `${f.cpr}% (needs ${f.required}%) · ${f.crime} ${f.position}` }))
      }
    ]);
  }
  function bankLine(queue) {
    const reqs = queue.requests;
    if (reqs.length === 0) return null;
    const open = reqs.filter((r) => r.status === "open").length;
    return {
      key: "banking",
      count: reqs.length,
      title: plural(reqs.length, "Bank request"),
      detail: [open > 0 && `${open} unclaimed`, `${shortMoney(reqs.reduce((n, r) => n + r.owed, 0))} pending`].filter(Boolean).join(" · "),
      tone: "amber",
      rows: reqs.map((r) => ({
        id: r.playerId,
        name: r.playerName,
        info: `$${formatNumber(r.owed)} · ${r.status === "open" ? "unclaimed" : `claimed by ${r.claimedBy ?? "a banker"}`}`
      }))
    };
  }
  function chainLine(server) {
    const chain = obj(server.chain);
    const rows = list(chain.rows);
    if (rows.length === 0) return null;
    const count = (g) => rows.filter((r) => r.group === g).length;
    return {
      key: "chains",
      count: rows.length,
      title: "Chain event",
      detail: `${str(chain.title) ?? "Last chain"} · ${[["silent", "Silent"], ["low", "Low"]].filter(([g]) => count(g) > 0).map(([g, label]) => `${count(g)} ${label}`).join(" · ")}`,
      tone: "amber",
      rows: rows.map((r) => ({
        id: num(r.id),
        name: str(r.name) ?? `#${num(r.id)}`,
        info: `online ${formatDuration(num(r.active_sec) ?? 0)} · ${num(r.attacks) ?? 0} hits`,
        group: r.group === "silent" ? "Silent" : "Low"
      }))
    };
  }
  function warLine(i, members) {
    const now = Math.floor(i.nowMs / 1e3);
    const war = rankedWar(i.wars, i.factionId);
    if (!war || war.start > now || war.end != null && war.end <= now || members.length === 0) return null;
    const r = warReadiness(members, now);
    const away = members.filter((m) => m.state.toLowerCase() !== "okay");
    if (away.length === 0) return null;
    return {
      key: "war",
      count: r.total - r.ready,
      title: "Ranked war active",
      detail: `not ready · ${r.ready}/${r.total} ready`,
      tone: "red",
      rows: away.map((m) => ({
        id: m.id,
        name: m.name ?? `#${m.id}`,
        info: m.stateUntil != null && m.stateUntil > now ? `${m.state} · out in ${formatDuration(m.stateUntil - now)}` : m.stateDescription ?? m.state
      }))
    };
  }
  function applicationLine(raw, nowMs) {
    const now = Math.floor(nowMs / 1e3);
    const apps = list(obj(raw).applications).filter((a) => (str(a.status) ?? "active").toLowerCase() === "active").map((a) => ({ user: obj(a.user), expires: num(a.expires) ?? num(a.valid_until) }));
    if (apps.length === 0) return null;
    const soon = apps.filter((a) => a.expires != null && a.expires > now && a.expires - now <= 86400).length;
    return {
      key: "recruiting",
      count: apps.length,
      title: plural(apps.length, "Application"),
      detail: soon > 0 ? `${soon} expiring soon` : "Recruiting · waiting for an answer",
      tone: "amber",
      rows: apps.map((a) => ({
        id: null,
        // not a member yet: nothing to Write that Overseer could log
        name: str(a.user.name) ?? "Applicant",
        info: [num(a.user.level) != null && `Lvl ${num(a.user.level)}`, a.expires != null && a.expires > now && `expires in ${formatDuration(a.expires - now)}`].filter(Boolean).join(" · ")
      }))
    };
  }
  function armoryLine(items, server) {
    const t = thresholdsFromAreaRows(server.area_settings ?? []);
    const { low } = armoryBriefing(items, t.armoryLow, server.low_stock_rules ?? []);
    if (low.length === 0) return null;
    return {
      key: "armory",
      count: low.length,
      title: "Armory",
      detail: `${low.length} low on stock`,
      tone: "red",
      rows: low.map((it) => ({ id: null, name: it.name ?? `Item #${it.id}`, info: `${formatNumber(it.available)} usable of ${formatNumber(it.quantity)}` }))
    };
  }
  function buildHighlights(i) {
    const server = obj(i.server);
    const members = liveMembers(i.members);
    const lastSeen = new Map(members.map((m) => [m.id ?? 0, m.lastActionTimestamp]));
    const memberRows = i.server == null ? [] : memberLines(server, lastSeen);
    const faction = [
      // Without the faction's own bars the OC line would flag people on the defaults.
      i.crimes == null || i.server == null ? null : ocLine(i, members, server),
      i.bankQueue?.canView ? bankLine(i.bankQueue) : null,
      chainLine(server),
      warLine(i, members),
      i.applications == null ? null : applicationLine(i.applications, i.nowMs),
      i.armory == null || i.server == null ? null : armoryLine(i.armory, server)
    ].filter((l) => l != null);
    const issues = {};
    const stored = /* @__PURE__ */ new Set();
    for (const m of list(server.flagged)) {
      issues[num(m.id) ?? 0] = list(m.flags).map((f) => str(f.label) ?? String(f.type));
      stored.add(num(m.id) ?? 0);
    }
    for (const r of list(server.recruits)) {
      issues[num(r.id) ?? 0] = Array.isArray(r.left) ? r.left.map(String) : [];
      stored.delete(num(r.id) ?? 0);
    }
    const jailed = members.filter((m) => m.state.toLowerCase() === "jail").length;
    const joining = num(server.in_onboarding) ?? 0;
    const missing = [];
    if (i.server == null) missing.push("flags");
    if (i.members == null) missing.push("members");
    if (i.crimes == null) missing.push("OCs");
    if (i.bankQueue == null) missing.push("bank requests");
    if (i.wars == null) missing.push("the war");
    return {
      online: members.length > 0 ? { online: members.filter((m) => m.onlineStatus === "Online").length, total: members.length } : null,
      members: memberRows,
      faction,
      note: [jailed > 0 && `${jailed} jailed`, joining > 0 && `${joining} in onboarding`].filter(Boolean).join(" · "),
      issues,
      roster: members.filter((m) => m.id != null && m.name).map((m) => ({ id: m.id, name: m.name })),
      flagsAsOf: str(server.flags_as_of),
      storedFlags: [...stored],
      missing
    };
  }

  // src/leaderReads.ts
  var soft = (p) => p.catch(() => null);
  async function armoryStock(d) {
    const parts = await Promise.all(ARMORY_CATEGORIES.map(async (cat) => {
      const pages = [];
      for (let page = 0; page < 5; page++) {
        const parsed = parseArmoryInventoryPage(
          await d.torn(`/faction/inventory?cat=${cat}&limit=${ARMORY_PAGE_LIMIT}&offset=${page * ARMORY_PAGE_LIMIT}`),
          cat
        );
        pages.push(parsed.items);
        if (!parsed.next) break;
      }
      return mergeItems(pages);
    }).map(soft));
    return parts.every((p) => p == null) ? null : parts.flatMap((p) => p ?? []);
  }
  async function readHighlights(d, force) {
    await d.guard();
    return d.cached("highlights", 6e4, force, async () => {
      const [server, queue, members, crimes, wars, basic, applications, armory] = await Promise.all([
        soft(d.site("chain-watch", { action: "highlights" }).then((r) => obj(r).highlights ?? null)),
        soft(d.site("member-bank", { action: "queue" })),
        soft(d.torn("/faction/members")),
        soft(d.torn("/faction/crimes")),
        soft(d.torn("/faction/wars")),
        soft(d.cached("war:basic", 36e5, false, () => d.torn("/faction/basic"))),
        // Refused for a rank without Faction API Access: remembered, so it isn't asked again at once.
        d.cached("hl:applications", 5 * 6e4, false, () => soft(d.torn("/faction/applications"))),
        d.cached("hl:armory", 15 * 6e4, false, () => soft(armoryStock(d)))
      ]);
      const view = buildHighlights({
        nowMs: Date.now(),
        server,
        bankQueue: queue == null ? null : parseBankQueue(queue),
        members,
        crimes,
        wars,
        applications,
        armory,
        factionId: factionIdFrom(basic)
      });
      return { ok: true, view };
    });
  }
  async function readTemplates(d, force) {
    await d.guard();
    return d.cached("mail:templates", 5 * 6e4, force, async () => ({
      ok: true,
      set: parseTemplates(await d.site("chain-watch", { action: "templates", formats: ["html"] }))
    }));
  }
  async function readMails(d, force) {
    await d.guard();
    return d.cached("mail:recent", 6e4, force, async () => ({
      ok: true,
      mails: parseMails(await d.site("chain-watch", { action: "mail_recent" }))
    }));
  }
  async function reportMail(d, mail) {
    await d.guard();
    const m = obj(mail);
    const res = obj(await d.site("chain-watch", {
      action: "mail_log",
      via: d.via,
      member_id: Number(m.member_id),
      template: typeof m.template === "string" ? m.template : null,
      subject: String(m.subject ?? "").slice(0, 200),
      format: m.format === "html" ? "html" : "text",
      body: String(m.body ?? "").slice(0, m.format === "html" ? 2e4 : 1e4),
      issues: Array.isArray(m.issues) ? m.issues.slice(0, 20) : []
    }));
    d.forget("mail:recent");
    return { ok: true, at: typeof res.sent_at === "string" ? res.sent_at : (/* @__PURE__ */ new Date()).toISOString(), by: typeof res.by === "string" ? res.by : "you" };
  }

  // src/script/pages.ts
  var CACHE_MAX_MS = 36e5;
  function pageCache(api, now = () => Date.now()) {
    const fresh = (c) => Object.fromEntries(Object.entries(c).filter(([, v]) => {
      const age = now() - Number(v?.at);
      return age >= 0 && age < CACHE_MAX_MS;
    }));
    const running = /* @__PURE__ */ new Map();
    return {
      async cached(key, ttlMs, force, read) {
        const hit = fresh(api.loadCache())[key];
        if (!force && hit && now() - hit.at < ttlMs) return hit.value;
        const going = running.get(key);
        if (going) return going;
        const work = read().then((value) => {
          api.saveCache({ ...fresh(api.loadCache()), [key]: { at: now(), value } });
          return value;
        }).finally(() => running.delete(key));
        running.set(key, work);
        return work;
      },
      forget(prefix) {
        api.saveCache(Object.fromEntries(Object.entries(fresh(api.loadCache())).filter(([k]) => !k.startsWith(prefix))));
      }
    };
  }
  var extensionHere = () => document.documentElement.dataset.overseerExtension != null;
  function start(api) {
    if (!/^\/(factions|messages)\.php$/.test(location.pathname)) return;
    const deps = {
      via: "script",
      guard: async () => {
        if (api.canLead() !== true) throw new Error("Command is for faction leadership.");
      },
      torn: api.torn,
      site: api.site,
      ...pageCache(api)
    };
    const answer = (m) => {
      if (m.type === "highlights") return readHighlights(deps, m.force === true);
      if (m.type === "templates") return readTemplates(deps, m.force === true);
      if (m.type === "mails") return readMails(deps, m.force === true);
      if (m.type === "mailLog") return reportMail(deps, m.mail);
      return Promise.reject(new Error("Not in the Overseer Script."));
    };
    setHost({
      send: answer,
      get: async (keys) => Object.fromEntries(keys.map((k) => [k, api.get(k)])),
      set: async (values) => Object.entries(values).forEach(([k, v]) => api.set(k, v))
    });
    const look = () => {
      if (extensionHere()) return;
      const on = api.enabled();
      const state = {
        ok: true,
        connected: true,
        player: null,
        chain: null,
        oc: null,
        canLead: on && api.canLead() === true,
        prefs: { tornSidebar: false, tornCrimes: false, tornCommand: on, tornWar: false }
      };
      ensureBars(state);
      ensureCompose(state);
    };
    let pending = false;
    const soon = () => {
      if (pending) return;
      pending = true;
      setTimeout(() => {
        pending = false;
        look();
      }, 250);
    };
    void readComposePrefs().then(() => {
      new MutationObserver(soon).observe(document.body, { childList: true, subtree: true });
      window.addEventListener("hashchange", soon);
      setInterval(soon, 2e3);
      soon();
    });
  }
  return __toCommonJS(pages_exports);
})();
  // <<< Overseer pages

  const LEADER_ACCESS_MS = 10 * 60_000; // how long the site's yes/no is trusted between pages
  const LEADER_WAIT_MS = 6_000; // the script's own schedule poll usually answers first
  let leaderAskedAt = 0;
  let leaderStartedAt = 0;

  const leaderExtensionHere = () => document.documentElement?.dataset?.overseerExtension != null;
  const leaderSettingVisible = () => state.watch?.viewer?.can_lead === true || gmGet(STORE.leaderAccess, null)?.lead === true;

  /** The site's answer, from the schedule poll or a recent ask; null = not known yet. */
  function leaderAccess() {
    const viewer = state.watch && state.watch.viewer;
    if (viewer && typeof viewer.can_lead === "boolean") return viewer.can_lead;
    const kept = gmGet(STORE.leaderAccess, null);
    const age = kept ? Date.now() - Number(kept.at) : NaN;
    if (kept && kept.k === keyTag(settings().tornKey) && age >= 0 && age < LEADER_ACCESS_MS) return kept.lead === true;
    askLeaderAccess();
    return null;
  }

  // A signup link replaces the schedule poll (token mode), so nothing else would ever say
  // who this is. Ask once, a few seconds in, and not again for a minute if it fails.
  function askLeaderAccess() {
    const now = Date.now();
    if (now - leaderStartedAt < LEADER_WAIT_MS || now - leaderAskedAt < 60_000 || !settings().tornKey) return;
    leaderAskedAt = now;
    ensureVerifiedSession()
      .then(() => callFunction("chain-watch", { action: "get" }))
      .then((res) => gmSet(STORE.leaderAccess, { k: keyTag(settings().tornKey), at: Date.now(), lead: res?.viewer?.can_lead === true }))
      .catch(() => { /* the bars simply do not show */ });
  }

  function startLeaderPages() {
    leaderStartedAt = Date.now();
    try {
      OverseerPages.start({
        torn: (path) => tornFetch(path),
        site: async (slug, body) => {
          await ensureVerifiedSession();
          return callFunction(slug, body);
        },
        canLead: leaderAccess,
        enabled: () => readBool(STORE.leaderTools, true),
        get: (key) => gmGet(`tocw_${key}`, undefined),
        set: (key, value) => gmSet(`tocw_${key}`, value),
        // Tagged with the key it was read with, so another account never sees it.
        loadCache: () => {
          const kept = leaderMemory || gmGet(STORE.leaderCache, null);
          return kept && kept.k === keyTag(settings().tornKey) && kept.v ? kept.v : {};
        },
        saveCache: (v) => {
          leaderMemory = { k: keyTag(settings().tornKey), v };
          gmSet(STORE.leaderCache, leaderMemory);
        },
      });
    } catch (error) {
      console.error("[Torn Overseer Chain Watch] Command bar not started", error);
    }
  }
  // Also kept in memory: Torn PDA's storage may not hold it at all.
  let leaderMemory = null;

  function boot() {
    if (!document.body) {
      setTimeout(boot, 100);
      return;
    }
    console.info("[Torn Overseer Chain Watch] loaded", location.href);
    // WO-36: an Overseer "Open in Torn" link lands here with a one-time draft id.
    maybeRunCompose();
    window.addEventListener("hashchange", maybeRunCompose);
    maybeAddProfileStar();
    migrateSecretsFromLocalStorage();
    createLauncher();
    // Persisted-on alarms: browsers block audio until a user gesture, so prime the
    // audio context on the first tap/click anywhere on the page.
    if (state.alarm) document.addEventListener("pointerdown", () => primeAudio(), { once: true });
    try {
      createShell();
      render();
    } catch (error) {
      console.error("[Torn Overseer Chain Watch] render failed", error);
    }
    // A screen wake lock is dropped whenever the tab hides; re-evaluate (re-acquire or
    // release) each time visibility changes, and resume the poll loop on return.
    document.addEventListener("visibilitychange", () => {
      updateWakeLock();
      // Drop the polling lease the moment this window is backgrounded, so the window the
      // member is actually looking at picks it up rather than waiting out the lease.
      if (document.visibilityState !== "visible") {
        releasePollLeader();
        return;
      }
      // Polling is paused while the tab is backgrounded, so coming back is exactly when
      // the snapshot is oldest. Re-read immediately rather than waiting out a poll delay
      // and showing the user a stale chain in the meantime.
      if (chainStaleness().stale) void refreshAll(false);
      else scheduleNextRefresh();
    });
    // Kick off the live-data loop (refreshAll re-arms itself via scheduleNextRefresh,
    // polling fast while a chain is live and easing off otherwise).
    setTimeout(() => void refreshAll(false), 800);
    // 1s tick updates ONLY the countdown text in place — no innerHTML rebuild, so it
    // never resets the user's scroll position or fights their interaction between polls.
    setInterval(tick, 1000);
    startBankWatch();
    startGiveWatch();
    // v0.31.0: on Torn's attack page, tell the War Room who you are fighting (Assist).
    startFightWatch();
    // v0.32.0: the War tab (peek a minute, full state while it's on screen) and the claim
    // strip on Torn's attack page.
    startWarWatch();
    startAttackBanner();
    startLeaderPages();
  }

  // Surgical per-second update: refresh the drop-timer / "starts in" text without
  // re-rendering the panel. Full re-renders happen on data polls (which preserve scroll).
  function tick() {
    try {
      // Re-anchor to torn.com's own chain bar first, so everything below (alarms, the
      // countdown, the staleness check) works off the freshest truth available.
      syncChainFromSidebar();
      // Alarms run regardless of visibility — they exist to alert you when the panel
      // is collapsed or hidden and you're not watching it.
      evaluateAlarms();
      updateWakeLock();
      tickDock();
      if (state.hidden || dockActive()) return;
      if (state.collapsed) {
        // Minimized: only the compact status drop-timer is visible — keep it ticking.
        const cel = document.getElementById("tocw-ctimer");
        if (cel && state.chain?.active) {
          const remaining = chainRemaining();
          cel.textContent = duration(remaining);
          cel.className = `tocw-cstatus-timer ${timerUrgencyClass(remaining)}`;
        }
        return;
      }

      const el = document.getElementById("tocw-timer");
      if (el) {
        // Preserve the base class (full-panel .tocw-big vs focus-mode .tocw-focus-timer),
        // only swapping the urgency modifier.
        const base = el.classList.contains("tocw-focus-timer") ? "tocw-focus-timer" : "tocw-big";
        if (state.chain?.active) {
          const remaining = chainRemaining();
          el.textContent = duration(remaining);
          el.className = `${base} ${timerUrgencyClass(remaining)}`;
        } else {
          const event = state.watch?.event || state.signup?.event || null;
          const seconds = event ? countdownTo(event.starts_at) : null;
          el.textContent = event ? `Starts in ${duration(seconds)}` : "--";
          el.className = base;
        }
      }

      // The viewer's own shift countdown ("on watch — ends in / starts in").
      const shiftEl = document.getElementById("tocw-shift-timer");
      if (shiftEl) {
        const { active, next } = viewerShiftStatus();
        if (active) shiftEl.textContent = duration(Math.max(0, Math.floor((new Date(active.end).getTime() - Date.now()) / 1000)));
        else if (next) shiftEl.textContent = duration(countdownTo(next.start));
      }

      // Everything else that measures time — "last attack … ago", the handoff countdown.
      // Without this they only moved when a poll rebuilt the panel, so they advanced in
      // 3-second jumps and looked stuck in between.
      const box = document.getElementById("tocw");
      if (box) tickRelativeTimes(box);
    } catch (error) {
      console.error("[Torn Overseer Chain Watch] tick failed", error);
    }
  }

  if (!IS_BROWSER) {
    // Node: export the pure helpers for the unit tests and never boot the UI.
    if (typeof module === "object" && module && module.exports) {
      module.exports = {
        state,
        OverseerPages,
        leaderAccess,
        startLeaderPages,
        settings,
        gmGet,
        warPoll,
        warLoop,
        gmSet,
        STORE,
        toggleTarget,
        addTargetIds,
        readTargetNames,
        savedFfKey,
        rememberPdaFfKey,
        forgetFfKey,
        keyInfoIsFull,
        MAX_TARGETS,
        saveSessionToken,
        keyTag,
        attackTargetFromUrl,
        fightLooksOver,
        shouldBeat,
        parseChain,
        parseAttacks,
        serverLiveChain,
        parseTargetIds,
        parseThresholds,
        cleanThresholdArray,
        validHttpUrl,
        compareVersions,
        extractSignupToken,
        parseResponseMeta,
        stalenessFromMeta,
        noteServerClock,
        serverClockOffsetSec,
        resetClockSamplesForTests,
        validateSchedule,
        parseTctInput,
        currentAndNextShift,
        leaderboardWindowStart,
        factionMemberIds,
        noteEndBehaviour,
        allShifts,
        coversAt,
        render,
        renderBankQueue,
        renderBankTab,
        renderSlot,
        renderSignupShifts,
        renderKeyGate,
        renderSlotActionForm,
        rosterList,
        filterRoster,
        openSlotAction,
        parseRoster,
        rosterName,
        statusInfo,
        statusIsOffline,
        statusClass,
        statusText,
        secondsSinceTorn,
        tickRelativeTimes,
        profileLink,
        absentMembers,
        normalizedShifts,
        coverageGaps,
        handoffStatus,
        chainWarmup,
        chainStaleness,
        chainRemaining,
        nextBonus,
        duration,
        noteChainHits,
        noteChainTimer,
        clearChainEstimate,
        activeTab,
        renderTabs,
        agoText,
        parseOvwToken,
        stripOvw,
        recipientMatches,
        bodyLines,
        fillEditor,
        tornFetch,
        tornLegacyFaction,
        tornPauseLeft,
        TORN_PAUSE_KEY,
        parseGiveBalance,
        parseGiveMember,
        giveVerdict,
        giveState,
        findGiveForm,
        drawGivePanel,
        startGiveWatch,
        setNativeValue,
        availableTabs,
        renderBankTab,
        renderBankQueue,
        renderBankTab,
        bankOpenRequests,
        bankAlert,
        noteBankStatus,
        markBankSeen,
        updateLauncher,
        createLauncher,
        findSidebarAnchor,
        ensureDock,
        renderDock,
        dockActive,
        dockChip,
        setDockMode,
        money,
        warFormatCountdown,
        warFormatSpan,
        warActivityOf,
        warStateKindOf,
        warReservationSecondsLeft,
        warClaimView,
        warMyBadgeView,
        warStatusUpdateNotice,
        warFlightUpdateNotice,
        warRoughDuration,
        warRuleLocks,
        warBuildCards,
        warSwitchCheck,
        warSortCards,
        warListRows,
        warAttacksNotice,
        warRosterNotice,
        warReleasedNotice,
        warJumpNoticeText,
        warJumpTitle,
        warJumperNoticeText,
        warAlarmPlans,
        warDueNow,
        warRulesStrip,
        warHiddenLine,
        warParseUserBars,
        warScoreFromWars,
        parseFfStats,
        warBannerFor,
        warAdopt,
        warAlert,
        renderWarTab,
        renderWarPill,
        freshWarState,
      };
    }
  } else if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
