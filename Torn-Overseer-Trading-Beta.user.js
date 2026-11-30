// ==UserScript==
// @name         Torn Overseer Trading (beta)
// @namespace    torn-overseer
// @version      0.9.6
// @description  Beta of the Overseer trading module: prices trades from your Overseer pricelist, fills your bazaar from your Overseer sell list, shows cheaper bazaars on the item market, a Price check on any item, after-fee profit on the stock market, and deal alerts for your buy list on every page. Fills boxes only — never presses a Torn button for you.
// @author       OverSeerFulgrim
// @license      All rights reserved
// @supportURL   https://github.com/OverSeerFulgrim/TornOverseerScripts/issues
// @antifeature  membership  Needs a free Torn Overseer account (sign in at tornoverseer.com with a Limited Torn key)
// @match        https://www.torn.com/trade.php*
// @match        https://www.torn.com/bazaar.php*
// @match        https://www.torn.com/page.php?sid=ItemMarket*
// @match        https://www.torn.com/page.php?sid=stocks*
// @match        https://www.torn.com/item.php*
// @match        https://www.torn.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @connect      ijolgywtybadfuvyopeg.supabase.co
// @connect      tornexchange.com
// @connect      api.torn.com
// @run-at       document-end
// @downloadURL https://update.greasyfork.org/scripts/599500/Torn%20Overseer%20Trading%20%28beta%29.user.js
// @updateURL https://update.greasyfork.org/scripts/599500/Torn%20Overseer%20Trading%20%28beta%29.meta.js
// ==/UserScript==

// Torn Overseer Trading — the trading module of Torn Overseer (WO-29), published on Greasy Fork
// and bundled in the Torn Overseer browser extension. A small core (storage, sign-in, requests,
// router, panel helpers) plus page modules; the planned merge moves the `modules.*` blocks into
// the Chain Watch script unchanged and retires this file.
//
// Ground rules:
//  - One click = one action. The script fills inputs; the player presses Torn's own
//    Change / Accept / Buy / Confirm. Nothing is submitted on page load.
//  - Never hides Torn's own warnings.
//  - Every third-party string reaches the page as TEXT (textContent), never innerHTML.
//  - The Torn key lives in GM storage only (same rule as Chain Watch); the site keeps no copy
//    (connect-torn-key persist:false). PDA's injected key is used, never saved.
//
// Selectors marked VERIFY have not yet been confirmed against the live page; each mark says
// what to look for. They are checked by hand on torn.com (Claude does not test on torn.com),
// and the mark comes out once one is confirmed — the list is in torn-overseer-v2's
// docs/improvement-review-fixes-plan.md (WO-94 #17).

(function () {
  "use strict";

  const IS_BROWSER = typeof window !== "undefined" && typeof document !== "undefined";
  if (IS_BROWSER) {
    if (window.__tornOverseerTradingBetaLoaded) return;
    window.__tornOverseerTradingBetaLoaded = true;
    // Graduation guard (TS-6): once Trading lives in the merged script, step aside.
    if (window.__tornOverseerTradingModuleLoaded) return;
    // WO-51: the Torn Overseer browser extension runs this same file (where __OVS_EXT__ is
    // defined) and marks the page at document_start. The userscript copy steps aside there,
    // so someone with both installed never gets two panels.
    if (typeof __OVS_EXT__ === "undefined" && document.documentElement.dataset.overseerExtension) return;
  }

  const VERSION =
    (typeof GM_info === "object" && GM_info && GM_info.script && typeof GM_info.script.version === "string"
      ? GM_info.script.version
      : "") || "0.7.6";
  const FUNCTIONS_URL = "https://ijolgywtybadfuvyopeg.supabase.co/functions/v1";
  const ANON_KEY = "sb_publishable_Kz_QcUJAD6wzEdCEr6FbSg_3TO5JXek";
  const SITE_URL = "https://tornoverseer.com";
  const PDA_API_KEY = "###PDA-APIKEY###";

  const STORE = {
    tornKey: "totr_torn_key",
    sessionToken: "totr_session_token",
    dealPct: "totr_deal_pct",
    dealMin: "totr_deal_min",
    ignored: "totr_ignored",
    collapsed: "totr_collapsed",
    stockSentAt: "totr_stock_sent_at",
    sellMode: "totr_sell_mode",
    stripHeight: "totr_strip_height",
    sellCache: "totr_sell_cache", // 0.8.18: last sell_prices answers (prices only, no secrets)
    keepOff: "totr_keep_off", // 0.8.25: item ids whose "keep 1" is switched off (Fill lists them all)
    quoteCache: "totr_quote_cache", // 0.8.40: light quotes (market value, your buy price, stock) for 5 minutes
    imLowCache: "totr_im_low_cache", // 0.8.40: item-market lows read with your key, for 30 minutes
    repriceRules: "totr_reprice_rules", // 0.9.0: last reprice rules the site answered (offline fallback)
    flagSeen: "totr_flag_seen", // 0.9.0: itemId → { kind, since } for "wait one check"
  };
  const SECRET_KEYS = new Set([STORE.tornKey, STORE.sessionToken]);

  const DEFAULT_DEAL_PCT = 90;
  /** 0.8.13: the Deals panel's "at least X% under your price" choices. 0 = every deal (default). */
  const DEAL_MIN_OPTIONS = [0, 5, 10, 20];
  /** Torn's item market sales tax, paid by the seller at the moment of sale (wiki: 5% since
   *  2025-06-22; an anonymous listing pays a further 10%, which we don't assume). */
  const MARKET_FEE_RATE = 0.05;
  /** A resale has to clear at least this much after the fee before we call it a flip. */
  const MIN_FLIP_PCT = 1.5;
  /** 0.8.8 (WO-89): a resale judged against the MARKET (cheapest bazaar, item-market low) rather
   *  than your own target has to clear this much — matching the low eats margin. */
  const MIN_REALISTIC_PCT = 5;
  /** 0.8.8 (WO-89): "below your cost" needs the listing at least this far under your average. */
  const BELOW_COST_PCT = 2;
  /** 0.8.8 (WO-89): item-market lows read for a bazaar page's cheap-vs-MV listings — per page load,
   *  and how long one answer stands. Each is a Torn call with your key, so few and cached. */
  const IM_CHECKS_PER_PAGE = 6;
  const IM_LOW_TTL_MS = 30 * 60000;
  /** Trades at or over this total get a "Big cash trade" pill (mug-risk reminder). */
  const BIG_TRADE_TOTAL = 25_000_000;

  // ---------------------------------------------------------------------------------------
  // Pure helpers (exported for node tests at the bottom)
  // ---------------------------------------------------------------------------------------

  /** Which module owns this page, or null. Order matters: own bazaar before someone else's. */
  function routeFor(loc) {
    const path = String(loc.pathname || "");
    const search = String(loc.search || "");
    const hash = String(loc.hash || "");
    if (path === "/trade.php") return "trade";
    if (path === "/bazaar.php") {
      const params = new URLSearchParams(search);
      if (params.get("userId") || params.get("userID")) return "bazaarOther";
      if (/^#\/(add|manage)?$/.test(hash) || hash === "" || hash === "#/") return "bazaarOwn";
      return "bazaarOwn";
    }
    if (path === "/page.php" && /(^|[?&])sid=ItemMarket(&|$)/.test(search.replace(/^\?/, "?"))) return "itemMarket";
    if (path === "/page.php" && /(^|[?&])sid=stocks(&|$)/i.test(search)) return "stocks";
    return null;
  }

  /** trade.php#step=view&ID=123 → { step: "view", tradeId: 123 } */
  function parseTradeHash(hash) {
    const raw = String(hash || "").replace(/^#\/?/, "");
    const params = new URLSearchParams(raw);
    const step = params.get("step") || "";
    const id = Number(params.get("ID") || params.get("id"));
    return { step, tradeId: Number.isSafeInteger(id) && id > 0 ? id : null };
  }

  /** 0.9.5 (WO-134): trade.php#step=start&userID=123 → 123 (the partner of a trade being started), else null. */
  function parseTradeUser(hash) {
    const params = new URLSearchParams(String(hash || "").replace(/^#\/?/, ""));
    const id = Number(params.get("userID") || params.get("userId") || params.get("XID"));
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }

  /** 0.9.5 (WO-134): how long "the trade you just started from the Best trader card" is remembered. */
  const TRADE_TARGET_MS = 30 * 60000;
  /** The remembered trade partner when still fresh, else null. */
  function tradeTargetFor(stored, nowMs) {
    if (!stored || typeof stored !== "object") return null;
    const id = Number(stored.traderId);
    const at = Number(stored.at);
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(at) || nowMs - at > TRADE_TARGET_MS || at > nowMs + 60000) return null;
    return id;
  }

  /** "Add items" step names Torn has used (case aside). VERIFY against a captured page. */
  function isAddItemsStep(step) {
    return /^add_?items?$/i.test(String(step || ""));
  }

  /**
   * 0.9.5 (WO-134): which saved pick item an Add items row is — by the item image's id when the
   * row has one, else by name (case and spacing aside). Null when it is not in the pick.
   */
  function pickForRow(row, items) {
    const list = Array.isArray(items) ? items : [];
    if (row && Number.isSafeInteger(row.itemId) && row.itemId > 0) {
      const byId = list.find((p) => Number(p.itemId) === row.itemId);
      if (byId) return byId;
    }
    const name = String((row && row.name) || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!name) return null;
    return list.find((p) => String(p.name || "").replace(/\s+/g, " ").trim().toLowerCase() === name) || null;
  }

  /** The amount to type: the picked qty, never over what Torn says you have (when it says). */
  function tradeFillQty(qty, have) {
    const q = Number(qty);
    if (!Number.isFinite(q) || q <= 0) return 0;
    const h = Number(have);
    return Math.floor(Number.isFinite(h) && h > 0 ? Math.min(q, h) : q);
  }

  /** "Xanax x40" → { name: "Xanax", qty: 40 }; "Pair of Ice Skates" → qty 1. */
  function parseItemLine(text) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return null;
    const m = clean.match(/^(.+?)(?:\s+x(\d{1,10}))?$/);
    if (!m) return null;
    const qty = m[2] ? Number(m[2]) : 1;
    if (!Number.isSafeInteger(qty) || qty <= 0) return null;
    return { name: m[1].trim(), qty };
  }

  /**
   * 0.7.4 (assessment slice 3): one trade line from its name cell. The NAME is the cell's first
   * text node; the QUANTITY may be in that node ("Xanax x40") or in a LATER text node of the same
   * cell. `ownText` must be the cell's DIRECT text nodes only — never descendants — because other
   * scripts (TornTools) inject child elements with their own numbers, and reading an injected
   * " x5" would inflate the total typed into a money box. If Torn renders the count inside a child
   * element this still reads 1, as before. VERIFY against a captured stacked-quantity trade page.
   */
  function parseItemNode(firstText, ownText) {
    const parsed = parseItemLine(firstText);
    if (!parsed) return null;
    if (/\sx\d{1,10}\s*$/.test(String(firstText || "").replace(/\s+/g, " ").trim())) return parsed;
    const rest = String(ownText || "").replace(/\s+/g, " ");
    const at = rest.indexOf(parsed.name);
    const after = at >= 0 ? rest.slice(at + parsed.name.length) : rest;
    const m = after.match(/(?:^|\s)x\s?(\d{1,10})(?=\s|\$|$)/);
    if (!m) return parsed;
    const qty = Number(m[1]);
    return Number.isSafeInteger(qty) && qty > 0 ? { name: parsed.name, qty } : parsed;
  }

  /**
   * 0.7.4: a ranked weapon/armour piece's rarity from its trade line, or null. The server never
   * prices a line that carries one (it would otherwise price a yellow-ranked weapon as the plain
   * item). Torn marks rarity with a coloured glow class; any such class counts. VERIFY against a
   * captured trade holding a ranked weapon — until then an RW with no glow class still prices as
   * the plain item, as before.
   */
  function rarityFromClasses(classNames) {
    const m = String(classNames || "").match(/\bglow-(yellow|orange|red)\b/i);
    return m ? m[1].toLowerCase() : null;
  }

  /**
   * 0.7.4: the add-money step only offers the remembered total for THE SAME trade. The pending
   * total used to be offered on any add-money page within 30 minutes, so the next trade's money
   * box could be filled with the previous trade's total. When the add-money URL names a trade,
   * it must match; when it names none, only a total remembered in the last 5 minutes is offered.
   */
  function pendingMoneyFor(pending, hashTradeId, nowMs) {
    if (!pending || !(Number(pending.total) > 0) || !Number.isFinite(pending.at)) return null;
    const age = nowMs - pending.at;
    if (age < 0 || age >= 30 * 60_000) return null;
    if (hashTradeId != null && pending.tradeId != null) {
      return Number(pending.tradeId) === Number(hashTradeId) ? pending : null;
    }
    // One side names no trade: only a total remembered moments ago is trusted.
    return age < 5 * 60_000 ? pending : null;
  }

  /**
   * 0.7.4: "Fill money" is only offered for a total that matches what is in the trade NOW:
   * never while a re-price runs, never after a re-price FAILED (the panel still shows the old
   * total), and never once the other player's items differ from the ones that total was priced
   * for. `resultSig` is the signature the shown result was actually priced from — set only when
   * a pricing request succeeds.
   */
  function fillMoneyBlocked(st, currentSig) {
    if (!st || st.loading || st.error) return true;
    return !st.resultSig || currentSig !== st.resultSig;
  }

  /** "$48,212,000" → 48212000; junk → null */
  function parseMoney(text) {
    const m = String(text || "").match(/\$\s*([0-9][0-9,]*)/);
    if (!m) return null;
    const n = Number(m[1].replace(/,/g, ""));
    return Number.isSafeInteger(n) ? n : null;
  }

  /** First "$1,234" in an element, read text node by text node so a badge another script
   *  puts inside it (TornTools' "↓21%") is never glued onto the number. */
  function moneyIn(node) {
    if (!node) return null;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement;
      if (parent && parent.closest("input, .totr-chip, .totr-mini, [data-totr-ui]")) continue;
      const v = parseMoney(n.textContent);
      if (v != null) return { value: v, node: n };
      // 0.8.30: React renders `$${price}` as TWO text nodes ("$" and "212,000") — Torn's opened
      // bazaar listing does — so also read the parent's own text nodes joined (still not its
      // child elements, so another script's badge is never glued on).
      if (parent && !seen.has(parent)) {
        seen.add(parent);
        const own = [...parent.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join("");
        const joined = parseMoney(own);
        if (joined != null) return { value: joined, node: n };
      }
    }
    return null;
  }

  function fmtMoney(n) {
    return n == null || !Number.isFinite(n) ? "—" : "$" + Math.round(n).toLocaleString("en-US");
  }

  /** Markup over market value: 0% = exactly MV, never below, capped. */
  function clampPct(value, fallback, max, min = 0) {
    if (value === "" || value == null) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  /** How far a listed price sits from the fill target, in whole percent (+ = above). */
  /** "(11 in stock)" → 11. Null when the text has no stock count. */
  function parseStock(text) {
    const m = String(text || "").match(/\(\s*([\d,]+)\s+in stock\s*\)/i);
    if (!m) return null;
    const n = Number(m[1].replace(/,/g, ""));
    return Number.isSafeInteger(n) ? n : null;
  }

  /** A control that already fills the max ("Max", "fill max") — Torn's own or another script's. */
  function isMaxLabel(text) {
    return /^\s*(fill\s+)?max\s*$/i.test(String(text || ""));
  }

  /**
   * 0.8.21 (WO-99): Company → Stock, the balanced order. Tops every product up to the same
   * number of days at today's sales, as far as free storage (and company funds, when known)
   * allow, so nothing runs out before the rest — the same rule as Overseer's Company → Stock →
   * Plan order. items: [{ stock, daily, cost }] → { days, qty, units, cost }. Pure.
   */
  function balanceStock(items, freeSpace, funds) {
    const list = (items || []).map((it) => ({ stock: Math.max(0, Number(it.stock) || 0), daily: Math.max(0, Number(it.daily) || 0), cost: Math.max(0, Number(it.cost) || 0) }));
    const free = Math.max(0, Number(freeSpace) || 0);
    const cap = funds == null || !Number.isFinite(Number(funds)) ? null : Math.max(0, Number(funds));
    const need = (d) => list.map((it) => (it.daily > 0 ? Math.max(0, Math.floor(it.daily * d - it.stock)) : 0));
    const fits = (q) => {
      let u = 0, c = 0;
      for (let i = 0; i < q.length; i++) { u += q[i]; c += q[i] * list[i].cost; }
      return u <= free && (cap == null || c <= cap);
    };
    let lo = 0, hi = 365;
    for (let i = 0; i < 50; i++) { const mid = (lo + hi) / 2; if (fits(need(mid))) lo = mid; else hi = mid; }
    const qty = need(lo);
    let days = null;
    list.forEach((it, i) => { if (it.daily > 0) { const d = (it.stock + qty[i]) / it.daily; days = days == null ? d : Math.min(days, d); } });
    return { days, qty, units: qty.reduce((a, n) => a + n, 0), cost: qty.reduce((a, n, i) => a + n * list[i].cost, 0) };
  }

  /**
   * 0.8.5 (WO-85): the Manage row's stock word from `sell_prices`' `stock`
   * ({ freeUnits, unknownUnits, paidUnits, freeWords }). All free → "FREE · LOOT"; mixed →
   * "n FREE"; nothing paid and nothing free → "GIFT · COST UNKNOWN"; else nothing. Pure.
   * (Ported from the extension's bundled copy, where it shipped as 0.8.4.)
   */
  function freeLabel(stock) {
    if (!stock) return null;
    const free = Number(stock.freeUnits) || 0, unk = Number(stock.unknownUnits) || 0, paid = Number(stock.paidUnits) || 0;
    if (free > 0 && paid === 0 && unk === 0) {
      const word = Array.isArray(stock.freeWords) && stock.freeWords[0] ? stock.freeWords[0] : "free";
      return { kind: "free", text: `FREE · ${word.toUpperCase()}`, title: `All ${free.toLocaleString("en-US")} you hold cost you nothing (${(Array.isArray(stock.freeWords) ? stock.freeWords : []).join(", ") || "free"}) — safe to list at $1.` };
    }
    if (free > 0) return { kind: "free", text: `${free.toLocaleString("en-US")} FREE`, title: `${free.toLocaleString("en-US")} of the ones you hold cost you nothing${paid ? "; the rest were bought" : ""}${unk ? "; some have no known cost" : ""}.` };
    if (unk > 0 && paid === 0) return { kind: "unknown", text: "GIFT · COST UNKNOWN", title: "Nobody paid an attributable price for these (a gift, a box's contents, the armory) — not free, just unknown." };
    return null;
  }

  /**
   * 0.8.6 (WO-83): what to put in an EMPTY quantity box when a listing opens — as many as you
   * can afford (all in stock if the money covers it) — and the line beside it. Null when the
   * box already holds something (the player typed it; never overwrite), when the price or
   * money can't be read, or when one is too dear (then `{ qty: 0, line: "can't afford one" }`
   * so the caller can still say so).
   */
  function prefillQty(price, stock, money, current) {
    if (current != null && String(current).trim() !== "") return null;
    if (price == null || money == null) return null;
    const p = Number(price); const m = Number(money);
    if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(m) || m < 0) return null;
    const qty = maxAffordable(p, stock, m);
    if (qty < 1) return { qty: 0, line: "can't afford one" };
    return { qty, line: `max · ${fmtMoney(qty * p)} total` };
  }

  /** How many you can buy: all in stock, or as many as the money on hand covers. 0 if not one. */
  function maxAffordable(price, stock, money) {
    const p = Number(price); const st = Number(stock); const m = Number(money);
    if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(m) || m < 0) return 0;
    const canPay = Math.floor(m / p);
    return stock != null && Number.isFinite(st) && st >= 0 ? Math.min(st, canPay) : canPay;
  }

  function driftPct(listedPrice, target) {
    if (!target || !Number.isFinite(listedPrice)) return null;
    return Math.round(((listedPrice - target) / target) * 100);
  }

  /**
   * WO-53 MC-4 — "you already hold this and it isn't selling", the same rule as the site's
   * stockSignalModel.notSelling: held for 30+ days AND nothing of it sold in 30 days. `stock`
   * is the quote's { onHand, oldestLotAt, sold30d } (null from an older server). Returns the
   * line to add to a deal chip's tooltip, or "" when there is nothing to say.
   */
  const NOT_SELLING_DAYS = 30;
  function notSellingLine(stock, nowMs) {
    if (!stock || !(stock.onHand > 0) || stock.sold30d > 0 || !stock.oldestLotAt) return "";
    const at = Date.parse(stock.oldestLotAt);
    if (!Number.isFinite(at)) return "";
    if (Math.floor((nowMs - at) / 86400000) < NOT_SELLING_DAYS) return "";
    return `You already hold ${Number(stock.onHand).toLocaleString("en-US")} · none sold in ${NOT_SELLING_DAYS} days`;
  }

  /**
   * WO-53 MC-3: where a bazaar sell price sits against the cheapest bazaar listing — the same
   * rules as the site's Bazaar tab (web/src/features/trading/sellMarketModel.ts): within 2% (or
   * under) = competitive, 2–10% over = above, over 10% = far above. No verdict (grey) when the
   * snapshot is over 3 h old, nobody lists the item, or the cheapest is a $1 / display listing
   * (under half the bazaar average with 20+ listings — the resale advisor's own guard).
   * `market` is sell_prices' { cheapest, bazaarAverage, listings, capturedAt, weekCheapest, yesterdayCheapest } or null.
   * Returns { band, gapPct, label, title } — label is "" when there is nothing to show.
   */
  const VS_COMPETITIVE_PCT = 2;
  const VS_FAR_ABOVE_PCT = 10;
  const VS_STALE_MS = 3 * 3600000;
  const VS_TREND_PCT = 10;
  function vsCheapest(sellAt, market, nowMs) {
    const none = (band, title) => ({ band, gapPct: null, label: "", title });
    if (!(Number(sellAt) > 0) || !market) return none("none", "");
    const at = Date.parse(market.capturedAt || "");
    if (!Number.isFinite(at)) return none("none", "");
    const age = Math.max(0, Math.floor((nowMs - at) / 60000));
    const checked = age < 60 ? `${age} min ago` : `${Math.floor(age / 60)} h ago`;
    if (nowMs - at > VS_STALE_MS) return { band: "stale", gapPct: null, label: "vs cheapest ?", title: `Cheapest-listing data is stale (checked ${checked})` };
    const cheapest = Number(market.cheapest);
    if (!(cheapest > 0) || market.listings === 0) return { band: "nobody", gapPct: null, label: "no listings", title: "Nobody is listing this in a bazaar" };
    const avg = Number(market.bazaarAverage);
    if (avg > 0 && Number(market.listings) >= 20 && cheapest < avg * 0.5) {
      return { band: "unclear", gapPct: null, label: "vs cheapest ?", title: `Cheapest listing ${fmtMoney(cheapest)} looks like a display price — set aside` };
    }
    // One day is not a market (site rule, 2026-10-31): against the week's median cheapest,
    // a one-day dip (>10% under, yesterday normal) is compared with the WEEK; two days running
    // is "falling" and compared with today; >10% over the week is "rising".
    const week = Number(market.weekCheapest) > 0 ? Number(market.weekCheapest) : null;
    let ref = cheapest;
    let trend = "";
    if (week != null) {
      const trendPct = ((cheapest - week) / week) * 100;
      if (trendPct < -VS_TREND_PCT) {
        const y = Number(market.yesterdayCheapest);
        const yesterdayNormal = market.yesterdayCheapest != null && Number.isFinite(y) && y >= week * (1 - VS_TREND_PCT / 100);
        if (yesterdayNormal) { ref = week; trend = ` · dipped today to ${fmtMoney(cheapest)} (week ${fmtMoney(week)})`; }
        else trend = ` · falling (week ${fmtMoney(week)})`;
      } else if (trendPct > VS_TREND_PCT) trend = ` · rising (week ${fmtMoney(week)})`;
    }
    const gapPct = ((Number(sellAt) - ref) / ref) * 100;
    const band = gapPct <= VS_COMPETITIVE_PCT ? "competitive" : gapPct <= VS_FAR_ABOVE_PCT ? "above" : "far_above";
    const rounded = Math.round(gapPct * 10) / 10;
    const label = `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)}%`;
    const listings = market.listings != null ? ` · ${Number(market.listings).toLocaleString("en-US")} listings` : "";
    const against = ref === cheapest ? `vs cheapest bazaar ${fmtMoney(cheapest)}` : `vs the week's cheapest ${fmtMoney(ref)}`;
    return { band, gapPct, label, title: `${against}${listings} · checked ${checked}${trend}` };
  }
  /**
   * 0.8.45 (plan step 8, rulebook F16): when a Manage row's $ turns red. Red means the listing
   * is costing you: under your floor, more than {@link MANAGE_OFF_PCT}% over the cheapest bazaar
   * (it won't sell), or more than {@link MANAGE_OFF_PCT}% under your sell-list price (money left
   * on the table). Anything else is gold, with the gap in the hint. Until 0.8.44 any listing 2%
   * off target either way went red, so hourly market moves turned most rows red. Unrounded.
   */
  const MANAGE_OFF_PCT = 10;
  function manageVerdict(listed, s, market, nowMs) {
    if (!s || !(Number(s.sellAt) > 0) || !(Number(listed) > 0)) return null;
    const sellAt = Number(s.sellAt);
    if (s.floor != null && listed < s.floor) return { text: "< floor", cls: "low", off: true, hint: `Listed under your floor (${fmtMoney(s.floor)}: what you paid + your %)` };
    const d = ((listed - sellAt) / sellAt) * 100;
    // Compared unrounded; shown in whole percent.
    const pct = (n) => `${Math.round(Math.abs(n))}%`;
    const vs = vsCheapest(listed, market, nowMs);
    if (vs.band === "far_above" && vs.gapPct != null) {
      return { text: `+${pct(vs.gapPct)}`, cls: "warn", off: true, hint: `Listed ${pct(vs.gapPct)} over the cheapest bazaar, so it is unlikely to sell` };
    }
    // No usable market read (none, stale, nobody listing, a display price): far over your own
    // sell-list price is the only signal left that it won't sell.
    const marketKnown = vs.band === "competitive" || vs.band === "above" || vs.band === "far_above";
    if (!marketKnown && d > MANAGE_OFF_PCT) {
      return { text: `+${pct(d)}`, cls: "warn", off: true, hint: `Listed ${pct(d)} over your sell-list price (${fmtMoney(sellAt)}), and there is no fresh cheapest-bazaar price to compare` };
    }
    if (d < -MANAGE_OFF_PCT) {
      return { text: `−${pct(d)}`, cls: "info", off: true, hint: `Listed ${pct(d)} under your sell-list price (${fmtMoney(sellAt)}), so you are leaving money on the table` };
    }
    if (Math.abs(d) < 2) return { text: "≈", cls: "ok", off: false, hint: `Within 2% of your sell-list price (${fmtMoney(sellAt)}) — Fill to match it exactly` };
    return { text: `${d > 0 ? "+" : "−"}${pct(d)}`, cls: "ok", off: false, hint: `Listed ${pct(d)} ${d > 0 ? "over" : "under"} your sell-list price (${fmtMoney(sellAt)}); fine to leave` };
  }

  /**
   * 0.9.0 reprice rules (decided with Fulgrim 2026-11-28; trader-script `reprice_rules`, edited in
   * the SETTINGS box). Manage flags a listed price for FIX only when one of these says so:
   *   floor  — under your floor (what you paid + your %): always.
   *   over   — Too expensive: more than overPct % over the cheapest REAL bazaar, one holding at
   *            least minQty of the item (20 listings of 1 each don't count). FIX: $1 under it.
   *   under  — Too cheap: more than underPct % under the cheapest other bazaar, any quantity.
   *            FIX: $1 under it.
   * Gaps under minGap dollars never flag, FIX never goes under the floor (`stuck` when the floor
   * is what holds a too-expensive price up), and with waitCheck a flag shows only when it is
   * still there at the next bazaar check (waitGate). Replaces the hard-coded 10% / any-amount-over
   * rules of 0.8.44–0.8.56, which turned most rows red over small hourly moves.
   */
  const REPRICE_DEFAULTS = Object.freeze({ overPct: 5, minQty: 2, underPct: 10, minGap: 100, waitCheck: true });
  function repriceRulesOf(raw) {
    const o = raw && typeof raw === "object" ? raw : {};
    const num = (v, lo, hi, d) => { const n = Number(v); return v !== "" && v != null && Number.isFinite(n) && n >= lo && n <= hi ? n : d; };
    return {
      overPct: num(o.overPct, 0, 100, REPRICE_DEFAULTS.overPct),
      minQty: Math.round(num(o.minQty, 1, 1000, REPRICE_DEFAULTS.minQty)),
      underPct: num(o.underPct, 0, 100, REPRICE_DEFAULTS.underPct),
      minGap: Math.round(num(o.minGap, 0, 1e9, REPRICE_DEFAULTS.minGap)),
      waitCheck: typeof o.waitCheck === "boolean" ? o.waitCheck : REPRICE_DEFAULTS.waitCheck,
    };
  }
  function repriceVerdict(listed, s, listings, rules) {
    listed = Number(listed);
    if (!(listed > 0)) return null;
    const R = repriceRulesOf(rules);
    const floor = s && s.floor != null && Number(s.floor) > 0 ? Math.round(Number(s.floor)) : null;
    if (floor != null && listed < floor) {
      return { kind: "floor", off: true, cls: "low", target: floor, stuck: false, hint: `Under your floor (${fmtMoney(floor)}: what you paid + your %)` };
    }
    const others = (Array.isArray(listings) ? listings : []).filter((l) => l && Number(l.price) > 0).slice().sort((a, b) => a.price - b.price);
    const pct = (n) => `${Math.round(n)}%`;
    const real = others.find((l) => Number(l.qty) >= R.minQty) || null;
    if (real) {
      const gap = listed - real.price;
      if (gap > 0 && gap >= R.minGap && (gap / real.price) * 100 > R.overPct) {
        let target = Math.round(real.price - 1);
        if (floor != null && target < floor) target = floor;
        const stuck = target >= listed;
        return {
          kind: "over", off: true, cls: "warn", target: stuck ? null : Math.max(1, target), stuck, ref: real.price,
          hint: `Too expensive: ${pct((gap / real.price) * 100)} over the cheapest bazaar with ${R.minQty}+ in stock (${fmtMoney(real.price)}, ${real.qty} there)`
            + (stuck ? `, and your floor (${fmtMoney(floor)}) won't let it go lower` : ""),
        };
      }
    }
    const any = others[0] || null;
    if (any) {
      const gap = any.price - listed;
      if (gap > 0 && gap >= R.minGap && (gap / any.price) * 100 > R.underPct) {
        return {
          kind: "under", off: true, cls: "info", target: Math.round(any.price - 1), stuck: false, ref: any.price,
          hint: `Too cheap: ${pct((gap / any.price) * 100)} under the cheapest other bazaar (${fmtMoney(any.price)}, ${any.qty} there)`,
        };
      }
    }
    return null;
  }
  /**
   * 0.9.0 "wait one check" (0.9.3: counted in bazaar CHECKS, not minutes). A too-expensive /
   * too-cheap flag first seen on one read of other bazaars is held back (waiting) until a LATER
   * read still shows it — the next 30-minute read, or REFRESH MARKET — so a seller who undercuts
   * and sells out never makes you reprice. Floor flags are never held. `seen` (itemId → { kind,
   * since = the read's time }) is changed in place; `checkAt` is the time of the read the verdict
   * came from. Returns the verdict (waiting: true while held) and whether `seen` changed.
   */
  const FLAG_WAIT_MS = 30 * 60_000; // how old a read may get before Manage reads again
  function waitGate(seen, itemId, verdict, checkAt, waitCheck) {
    const prev = seen[itemId];
    if (!verdict || verdict.kind === "floor") { if (prev) { delete seen[itemId]; return { verdict, changed: true }; } return { verdict, changed: false }; }
    let changed = false;
    if (!prev || prev.kind !== verdict.kind) { seen[itemId] = { kind: verdict.kind, since: checkAt }; changed = true; }
    if (!waitCheck || checkAt > seen[itemId].since) return { verdict, changed };
    return { verdict: { ...verdict, off: false, waiting: true }, changed };
  }


  /**
   * 0.8.45: the price FIX N fills. Your sell-list price, but never more than the cheapest bazaar
   * + {@link VS_COMPETITIVE_PCT}% when that is known and fresh (FIX used to list a Microwave 45%
   * over the market), and never under your floor.
   */
  function fixPrice(s, market, nowMs) {
    if (!s || !(Number(s.sellAt) > 0)) return null;
    let price = Number(s.sellAt);
    const vs = vsCheapest(price, market, nowMs);
    if (vs.band === "above" || vs.band === "far_above") {
      const ref = price / (1 + vs.gapPct / 100);
      price = Math.min(price, Math.round(ref * (1 + VS_COMPETITIVE_PCT / 100)));
    }
    if (s.floor != null && price < s.floor) price = Number(s.floor);
    return Math.max(1, Math.round(price));
  }


  /** What a sale at `price` puts in your pocket after Torn's item market fee. Null without a price. */
  /**
   * 0.7.11: how fresh the bazaar Fill targets are, for the Manage/Add header. `loadedAt` is when
   * this page asked Overseer for the targets (your sell list is applied then — edits made on the
   * site since need a reload), `refsAt` when the market values behind them were fetched, and
   * `marketAt` the oldest cheapest-listing scan among the rows. All ms, or null when unknown.
   * Returns { text, title, stale } — text "" when nothing has loaded yet.
   */
  const TARGETS_STALE_MS = 30 * 60000;
  const REFS_STALE_MS = 2 * 3600000;
  function ageText(ms) {
    const m = Math.max(0, Math.floor(ms / 60000));
    if (m < 1) return "just now";
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  }
  /** "5m ago", or "just now". */
  function agoText(ms) { const t = ageText(ms); return t === "just now" ? t : `${t} ago`; }
  function targetsAge(info, nowMs) {
    const { loadedAt, refsAt, marketAt } = info || {};
    if (!Number.isFinite(loadedAt)) return { text: "", title: "", stale: false };
    const ago = (at) => { const t = ageText(nowMs - at); return t === "just now" ? t : `${t} ago`; };
    const why = [];
    if (nowMs - loadedAt > TARGETS_STALE_MS) why.push("loaded a while ago — reload if you changed your sell list since");
    if (Number.isFinite(refsAt) && nowMs - refsAt > REFS_STALE_MS) why.push("market values are old");
    if (Number.isFinite(marketAt) && nowMs - marketAt > VS_STALE_MS) why.push("cheapest-listing scan is old");
    const lines = [
      `Fill targets loaded from Overseer ${ago(loadedAt)}.`,
      Number.isFinite(refsAt) ? `Market values (Torn Exchange) fetched ${ago(refsAt)}.` : "Market value age unknown.",
      Number.isFinite(marketAt) ? `Cheapest-listing scan ${ago(marketAt)} (oldest row).` : null,
      "Your sell list is applied when targets load — after changing it on the site, press ↻.",
    ].filter(Boolean);
    if (why.length) lines.unshift(`Worth a reload: ${why.join("; ")}.`);
    // The headline is the oldest thing the targets depend on.
    const oldest = Math.min(loadedAt, Number.isFinite(refsAt) ? refsAt : loadedAt);
    const age = ageText(nowMs - oldest);
    return { text: age === "just now" ? "TARGETS FRESH" : `TARGETS ${age.toUpperCase()} OLD`, title: lines.join("\n"), stale: why.length > 0 };
  }

  // ---- 0.8.18: slow or lost requests (Xnappum, 2026-11-12) ---------------------------------
  // The server answers in 1-5 s, but some calls from Europe never arrive and sat out the whole
  // 20 s timeout plus a 30 s pause. Reads now give up after 10 s and ask once more straight away,
  // and your bazaar page keeps the last sell-list prices it saw so a lost call isn't a blank page.
  /** Reads that are safe to send twice. Anything that writes is never retried on a timeout. */
  const RETRY_READS = new Set(["sell_prices", "quote", "price_check", "deals", "stock_stats", "price_trade", "hello", "items", "trade_pick"]);
  const FIRST_TRY_MS = 10_000;
  function isTimeoutError(err) { return /^Timed out calling /.test(String((err && err.message) || "")); }
  /**
   * The Supabase region the database lives in. Pinning functions there saves each read a trip
   * across the Atlantic for players in Europe; it changes nothing for players near Oregon.
   */
  const FUNCTION_REGION = "us-west-2";
  function withRegion(url, headers) {
    return String(url).startsWith(`${FUNCTIONS_URL}/`) ? { ...headers, "x-region": FUNCTION_REGION } : headers;
  }

  /** Last sell_prices answers on your own bazaar page, kept across visits. */
  const SELL_CACHE_CAP = 400;
  const SELL_CACHE_MAX_AGE_MS = 24 * 3600000;
  /** Cached prices older than this are shown, but Fill / FILL ALL / FIX won't type them. */
  const SELL_CACHE_FILL_MS = 10 * 60000;
  /** Store fresh answers (newest wins), keeping at most `cap` items. */
  function sellCachePut(cache, items, nowMs, cap = SELL_CACHE_CAP) {
    const out = { ...(cache && typeof cache === "object" ? cache : {}) };
    for (const it of Array.isArray(items) ? items : []) {
      if (it && Number.isInteger(it.itemId) && it.itemId > 0) out[it.itemId] = { at: nowMs, item: it };
    }
    const keys = Object.keys(out);
    if (keys.length > cap) {
      keys.sort((a, b) => out[a].at - out[b].at).slice(0, keys.length - cap).forEach((k) => delete out[k]);
    }
    return out;
  }
  /** Cached answers for `ids` that are under a day old, each marked with when it was loaded. */
  function sellCacheGet(cache, ids, nowMs, maxAgeMs = SELL_CACHE_MAX_AGE_MS) {
    const out = new Map();
    for (const id of ids) {
      const hit = cache && cache[id];
      if (!hit || !hit.item || !Number.isFinite(hit.at) || nowMs - hit.at > maxAgeMs || nowMs < hit.at - 60000) continue;
      out.set(id, { ...hit.item, cachedAt: hit.at });
    }
    return out;
  }
  /** Whether a sell-list answer may be typed into a price box: fresh, or cached under 10 minutes. */
  function canFillFrom(s, nowMs) {
    if (!s || s.sellAt == null) return false;
    return !Number.isFinite(s.cachedAt) || nowMs - s.cachedAt <= SELL_CACHE_FILL_MS;
  }

  /**
   * 0.8.40: light quotes (market value, your buy price, what you hold) are kept for 5 minutes
   * across page loads and tabs. They lived in the page's memory only, so every bazaar you opened
   * asked Overseer again for items it had answered a minute before. Stored with sellCachePut /
   * read with sellCacheGet (same shape: itemId → { at, item }).
   */
  const QUOTE_CACHE_MS = 5 * 60000;
  const QUOTE_CACHE_CAP = 600;
  /**
   * 0.8.40: one cache of item-market lows for every part of the script that reads Torn's item
   * market with your key (buy-page chips, Price check, deal alerts). Each kept its own answers,
   * and the chips' were forgotten on every page load. `low` may be null: "asked, nothing listed".
   */
  const IM_LOW_CACHE_CAP = 300;
  function lowCachePut(cache, itemId, low, nowMs, cap = IM_LOW_CACHE_CAP) {
    const out = { ...(cache && typeof cache === "object" ? cache : {}) };
    const id = Number(itemId);
    if (!Number.isInteger(id) || id <= 0) return out;
    const value = Number(low);
    out[id] = { at: nowMs, low: Number.isFinite(value) && value > 1 ? value : null };
    const keys = Object.keys(out);
    if (keys.length > cap) keys.sort((a, b) => out[a].at - out[b].at).slice(0, keys.length - cap).forEach((k) => delete out[k]);
    return out;
  }
  /** The cached entry ({ at, low }) for one item while it is under `ttlMs` old, else null. */
  function lowCacheGet(cache, itemId, nowMs, ttlMs) {
    const hit = cache && cache[itemId];
    if (!hit || !Number.isFinite(hit.at) || nowMs - hit.at >= ttlMs || nowMs < hit.at - 60000) return null;
    return { at: hit.at, low: hit.low == null ? null : Number(hit.low) };
  }

  function netAfterFee(price) {
    const n = Number(price);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.floor(n * (1 - MARKET_FEE_RATE));
  }

  /**
   * Buy at `askPrice`, resell on the item market at `marketValue`: profit after the fee, or null
   * when that isn't worth calling a flip (no MV, no profit, or under MIN_FLIP_PCT of the outlay).
   * Market value is an average, not a promised sale price — the chip says "if resold at MV".
   */
  function flipAtMarket(askPrice, marketValue) {
    const ask = Number(askPrice);
    const net = netAfterFee(marketValue);
    if (net == null || !Number.isFinite(ask) || ask <= 1) return null;
    const profit = net - ask;
    const pct = (profit / ask) * 100;
    return profit > 0 && pct >= MIN_FLIP_PCT ? { profit, pct } : null;
  }

  /**
   * 0.7.12: how the trader mostly sells, picked once ("How do you mostly sell?"). It decides
   * which resale chip the buy pages show, so a new trader sees only what fits their playstyle:
   *  - "market": flip chip = resale at Torn market value after the 5% fee, plus the amber
   *    "% OF MARKET" / "% vs MV" marks;
   *  - "bazaar": resale chip = your own sell-list price (what Fill would type), no fee;
   *  - "trade":  no resale chip — only "under your buy".
   * Not chosen yet (null) keeps the pre-0.7.12 marks (market) and shows the chooser.
   */
  const SELL_MODES = ["bazaar", "market", "trade"];
  const SELL_MODE_LABELS = { bazaar: "Bazaar", market: "Item Market", trade: "Trade" };
  function sellModeOf(raw) { return SELL_MODES.includes(raw) ? raw : null; }
  /** Whether the amber "% of market value" marks belong on this mode's pages. */
  function showsMarketPct(mode) { return mode !== "bazaar" && mode !== "trade"; }
  /**
   * 0.8.32: the item-market grid's green "X% OF MARKET" mark for Item Market sellers — the whole
   * percent to show, or null for no mark. No mark on stock you already hold that hasn't sold in
   * 30 days: until 0.8.28 the amber HOLD chip took that slot, and once it was gone a cheap
   * listing of stuck stock turned green.
   */
  /**
   * 0.8.33: colour + tooltip of the Bazaars strip's "% vs MV" chip (Item Market sellers). Green
   * only at or under your deal line — and, like the grid mark above, never on stock you already
   * hold that hasn't sold in 30 days: that listing stays grey and the tooltip says why.
   */
  /**
   * 0.8.46 (plan step 14, rulebook F2/F4): one short format for every "% of market value" chip,
   * "85% MV", with the full sentence in the tooltip — and the tooltip names WHICH market value
   * (these chips use Torn's, the site's Pricelist defaults to TE's). Replaces "85% OF MARKET"
   * and "−15.0% vs MV".
   */
  function pctMvLabel(pct) { return `${Math.round(100 + pct)}% MV`; }
  /** 0.8.50: which market value Overseer priced against ("Your prices follow" on Setup). */
  function mvName(source) { return source === "te_mv" ? "TE's market value" : "Torn's market value"; }
  function stripPctLook(pct, dealPct, stock, nowMs, source) {
    const dealLine = -(100 - dealPct);
    const of = `${Math.round(100 + pct)}% of ${mvName(source)}`;
    if (pct > 0) return { cls: "totr-chip--warn", title: `${of}: over it` };
    if (pct > dealLine) return { cls: "totr-chip--dim", title: `${of}: under it, but not at your deal line (${dealPct}%)` };
    const stuck = notSellingLine(stock, nowMs);
    if (stuck) return { cls: "totr-chip--dim", title: stuck };
    return { cls: "totr-chip--ok", title: `${of}: at or under your deal line (${dealPct}%)` };
  }
  function marketPctDeal(mode, price, marketValue, dealPct, stock, nowMs) {
    if (!showsMarketPct(mode) || !(Number(marketValue) > 0) || !(Number(price) > 1)) return null;
    if (price > marketValue * dealPct / 100) return null;
    if (notSellingLine(stock, nowMs)) return null;
    return Math.round((price / marketValue) * 100);
  }
  /**
   * 0.9.6 (WO-138): the most a bazaar resale may count — `resaleCap` from `sell_prices` (market
   * value, or your sell rule's own price when that is higher), else market value, else null (no
   * cap known). Other bazaars' ASKING prices and a sell-list price lifted by your floor or the
   * undercut are not what an item sells for: Diesel (MV $7,142) read "resell" at $8,117 because
   * the next bazaars asked $9,000. Pure.
   */
  function resaleCapFor(resaleCap, marketValue) {
    const c = Number(resaleCap);
    if (Number.isFinite(c) && c > 0) return c;
    const mv = Number(marketValue);
    return Number.isFinite(mv) && mv > 0 ? mv : null;
  }
  /** The resale chip for a listing at `askPrice`, or null when there is none worth showing. */
  function resaleFor(mode, askPrice, marketValue, sellAt, resaleCap) {
    if (mode === "trade") return null;
    if (mode === "bazaar") {
      const ask = Number(askPrice);
      const target = Number(sellAt);
      if (!Number.isFinite(ask) || ask <= 1 || !Number.isFinite(target) || target <= 0) return null;
      const cap = resaleCapFor(resaleCap, marketValue);
      const sell = cap != null ? Math.min(target, cap) : target;
      const profit = sell - ask;
      const pct = (profit / ask) * 100;
      return profit > 0 && pct >= MIN_FLIP_PCT ? { profit, pct, via: "bazaar", at: sell, capped: sell < target } : null;
    }
    const flip = flipAtMarket(askPrice, marketValue);
    return flip ? { ...flip, via: "market" } : null;
  }
  /** The chip text for a resale. */
  function resaleLabel(r) {
    return `${r.via === "bazaar" ? "resell" : "flip"} +${fmtMoney(r.profit)} (${r.pct.toFixed(1)}%)`;
  }
  /**
   * 0.8.8 (WO-89): the cheapest price the market itself says you could sell at — the cheapest
   * bazaar listing (matched, no fee; the same MC-3 snapshot and guards as `vsCheapest`) or the
   * item-market low after Torn's 5% fee (`itemMarketLow`, read live for a few listings). Your
   * sell-list target does not enter into it. Returns the better of the two as
   * { via, at, net, profit, pct } when it clears MIN_REALISTIC_PCT of the ask, else null. Pure.
   *
   * 0.8.31: the bazaar exit is the market's FLOOR, not the snapshot alone. `bazaarLow` is a live
   * cheapest bazaar listing (the strip's own cards, minus the one being judged) and caps a snapshot
   * that is up to 3 h old; and nobody pays a bazaar more than the item market is asking, so a known
   * `itemMarketLow` caps it too (`capped: "item_market"`). A $23,000 bazaar listing with the item
   * market at $22,278 used to read "resell +$3,984" off a $26,984 snapshot.
   */
  function realisticResale(ask, { market, itemMarketLow, bazaarLow, cap }, nowMs) {
    const a = Number(ask);
    if (!Number.isFinite(a) || a <= 1) return null;
    const out = [];
    // 0.9.6 (WO-138): neither exit counts more than `cap` (market value / your rule price) — the
    // cheapest bazaar and the item-market low are asking prices, and above market value they are
    // prices nobody is paying.
    const top = Number(cap);
    const capKnown = Number.isFinite(top) && top > 0;
    const rawLow = Number(itemMarketLow);
    const low = capKnown && Number.isFinite(rawLow) && rawLow > top ? top : rawLow;
    const imKnown = Number.isFinite(low) && low > 1;
    let base = null;
    if (market) {
      const at = Date.parse(market.capturedAt || "");
      const cheapest = Number(market.cheapest);
      const avg = Number(market.bazaarAverage);
      const display = avg > 0 && Number(market.listings) >= 20 && cheapest < avg * 0.5;
      if (Number.isFinite(at) && nowMs - at <= VS_STALE_MS && cheapest > 1 && market.listings !== 0 && !display) base = cheapest;
    }
    const live = Number(bazaarLow);
    if (Number.isFinite(live) && live > 1) base = base == null ? live : Math.min(base, live);
    if (base != null) {
      const overCap = capKnown && base > top;
      if (overCap) base = top;
      const at = imKnown ? Math.min(base, low) : base;
      out.push({ via: "bazaar_low", at, net: at, profit: at - a, capped: imKnown && low < base ? "item_market" : overCap ? "market_value" : null });
    }
    if (imKnown) {
      const net = netAfterFee(low);
      if (net != null) out.push({ via: "item_market", at: low, net, profit: net - a, capped: low < rawLow ? "market_value" : null });
    }
    let best = null;
    for (const r of out) {
      const pct = (r.profit / a) * 100;
      if (r.profit > 0 && pct >= MIN_REALISTIC_PCT && (!best || r.profit > best.profit)) best = { ...r, pct };
    }
    return best;
  }

  /**
   * 0.8.8 (WO-89): "the price dropped under what you paid" — a buy prompt on stock you already
   * hold (your average open-lot cost comes with the quote). Null unless you hold some with a known
   * cost and the ask is at least BELOW_COST_PCT under that average. Pure.
   */
  function belowCost(ask, quote) {
    const a = Number(ask);
    const avg = Number(quote && quote.avgCost);
    const qty = Number(quote && quote.avgCostQty) || 0;
    if (!Number.isFinite(a) || a <= 1 || !(avg > 0) || qty <= 0) return null;
    if (a > avg * (1 - BELOW_COST_PCT / 100)) return null;
    const after = Math.round((avg + a) / 2);
    const pct = ((avg - a) / avg) * 100;
    return {
      label: `BELOW YOUR COST ${fmtMoney(avg)}`,
      title: `You hold ${qty.toLocaleString("en-US")} at an average ${fmtMoney(avg)}; this is ${pct.toFixed(1)}% under it. Buying another ${qty.toLocaleString("en-US")} here would bring your average down to ${fmtMoney(after)}.`,
      avg, after, pct,
    };
  }

  /**
   * 0.8.11: what the bazaar on screen adds up to. `items` = [{ listed, held, costEach, sellAt }] per
   * Manage row (listed = the price typed, null when empty or $1). Returns { listed, paid, atTargets,
   * profit, unpriced, items } with sums over rows that carry each number, or null with no rows. Pure.
   */
  function bazaarWorth(items) {
    const out = { listed: 0, paid: 0, atTargets: 0, profit: 0, unpriced: 0, items: 0 };
    let anyCost = false;
    for (const it of Array.isArray(items) ? items : []) {
      const held = Number(it && it.held) > 0 ? Number(it.held) : 1;
      const listed = Number(it && it.listed);
      const cost = Number(it && it.costEach);
      const target = Number(it && it.sellAt);
      out.items += 1;
      if (Number.isFinite(listed) && listed > 1) out.listed += listed * held; else out.unpriced += 1;
      if (Number.isFinite(target) && target > 0) out.atTargets += target * held;
      if (Number.isFinite(cost) && cost > 0) {
        anyCost = true;
        out.paid += cost * held;
        if (Number.isFinite(listed) && listed > 1) out.profit += (listed - cost) * held;
      }
    }
    if (!out.items) return null;
    if (!anyCost) { out.paid = null; out.profit = null; }
    return out;
  }

  /** 0.8.8: the lowest asking price in a Torn item-market `listings` array (ignores $1 and junk). */
  function itemMarketLowFrom(listings) {
    let low = null;
    for (const l of Array.isArray(listings) ? listings : []) {
      const p = Number(l && l.price);
      if (Number.isFinite(p) && p > 1 && (low == null || p < low)) low = p;
    }
    return low;
  }

  /**
   * 0.7.15 (WO-80), reworked 0.8.8 (WO-89): what a buy page says about a listing at `ask`, after
   * "under your buy" (which the caller decides first). In order:
   *  - nothing: you already hold it and none sold in 30 days (`notSellingLine`) — no green resale
   *    on stuck stock. (0.8.28: was an amber HOLD chip; buy pages now only point at deals.)
   *  - "resale": green. Bazaar mode: your sell-list price when it is within 10% of the cheapest
   *    bazaar, otherwise what the MARKET says you could get (`realisticResale`: the cheapest bazaar
   *    matched, or the item-market low after fee) — so a stale target can no longer hide a real
   *    deal. Item Market mode: resale at MV after the fee, as before.
   *  - "below_cost": green — you hold this and the listing is under your average cost (`belowCost`),
   *    a prompt to buy and lower the average. Bazaar mode.
   *  - nothing: bazaar mode, your sell-list price is >10% over the cheapest bazaar (WO-53's line)
   *    and nothing above applies. (0.8.28: was an amber "TARGET +X% vs bazaar low" chip — a sell
   *    price problem, which Overseer's Sell tab and the auto-repricer handle, not a deal.)
   * `market` is the MC-3 snapshot carried by `sell_prices`; `stock` the quote's holding; `quote`
   * the light quote (avgCost/avgCostQty); `itemMarketLow` a live Torn item-market low or null. Pure.
   */
  function resaleVerdict({ mode, ask, marketValue, sellAt, resaleCap, market, stock, quote, itemMarketLow, bazaarLow }, nowMs) {
    const resale = resaleFor(mode, ask, marketValue, sellAt, resaleCap);
    const cap = resaleCapFor(resaleCap, marketValue);
    const vs = mode === "bazaar" ? vsCheapest(sellAt, market, nowMs) : null;
    const vsLine = vs && vs.label ? `your sell-list price ${fmtMoney(sellAt)} ${vs.label} ${vs.title}` : (mode === "bazaar" && Number(sellAt) > 0 ? `your sell-list price ${fmtMoney(sellAt)} · cheapest listing unchecked` : "");
    const resaleLine = resale ? (resale.via === "bazaar" ? (resale.capped ? `${resaleLabel(resale)} at ${fmtMoney(resale.at)}, about what it sells for (no fee in a bazaar) · your sell-list price ${fmtMoney(sellAt)} is above that and isn't counted` : `${resaleLabel(resale)} at your sell-list price ${fmtMoney(sellAt)} (no fee in a bazaar)`) : `${resaleLabel(resale)} resold at market value ${fmtMoney(marketValue)} after Torn's 5% fee`) : "";
    const stuck = notSellingLine(stock, nowMs);
    if (stuck) return null;
    // 0.8.31: a live floor (the item-market low, or a live bazaar listing) more than 10% under your
    // sell-list price makes that price unrealistic too, whatever the bazaar snapshot says.
    const liveFloor = [itemMarketLow, bazaarLow].map(Number).filter((n) => Number.isFinite(n) && n > 1);
    const floorLow = mode === "bazaar" && liveFloor.length && Number(sellAt) > 0 && Number(sellAt) > Math.min(...liveFloor) * (1 + VS_FAR_ABOVE_PCT / 100);
    const targetHigh = Boolean(vs && vs.band === "far_above") || floorLow;
    if (resale && !targetHigh) return { kind: "resale", label: resaleLabel(resale), title: [resaleLine, vsLine].filter(Boolean).join(" · "), resale, vs };
    if (mode === "bazaar") {
      const real = realisticResale(ask, { market, itemMarketLow, bazaarLow, cap }, nowMs);
      if (real) {
        const where = real.via === "bazaar_low"
          ? (real.capped === "item_market" ? `in your bazaar at the item-market low ${fmtMoney(real.at)} (no fee)` : real.capped === "market_value" ? `in your bazaar at ${fmtMoney(real.at)}, about what it sells for (no fee) · other bazaars ask more, which isn't counted` : `matching the cheapest bazaar ${fmtMoney(real.at)} (no fee)`)
          : (real.capped === "market_value" ? `on the item market at ${fmtMoney(real.at)}, about what it sells for → ${fmtMoney(real.net)} after Torn's 5% fee · listings there ask more, which isn't counted` : `on the item market at its low ${fmtMoney(real.at)} → ${fmtMoney(real.net)} after Torn's 5% fee`);
        const r = { profit: real.profit, pct: real.pct, via: "bazaar", real };
        return { kind: "resale", label: resaleLabel(r), title: [`${resaleLabel(r)} ${where}`, targetHigh ? vsLine : ""].filter(Boolean).join(" · "), resale: r, vs };
      }
      const cost = belowCost(ask, quote);
      if (cost) return { kind: "below_cost", label: cost.label, title: [cost.title, vsLine].filter(Boolean).join(" · "), resale: null, vs, cost };
    }
    return null;
  }

  /**
   * 0.8.34: the best trader (not you) paying MORE than your sell-list price — Price check's W3B
   * buyers (`buyingNow.w3bRows`) and, 0.8.35, its TE + Overseer traders (`buyingNow.otherBuyers`,
   * the Sell card's other sources; the caller is already left out). Null when nobody beats it or
   * there is no sell price. Pure.
   */
  /**
   * 0.8.43: Price check on the item market — section titles were h4s, which Torn's item market
   * blows up into huge grey headings; and the panel opened inside Torn's fixed-height item info
   * box, which cut it off after a few lines. Titles are plain divs now, and a panel whose spot
   * sits inside anything that clips floats above the page instead.
   */
  /**
   * 0.8.42: when "fix it to your sell-list price" would be the wrong advice. On Manage the red $
   * flags a listed price that is off the sell-list price and offered to fill that price — even
   * when every other bazaar asks far more (a $999 listing was told to "fix" to $463 with the
   * cheapest bazaar at $700). Returns { cheapest, target } when the listed price is ABOVE the
   * sell-list price and the cheapest bazaar we trust (fresh, not a display price) is at least 2%
   * above it too: `target` is $1 under that cheapest, never under your floor. Null otherwise —
   * the ordinary fix stands.
   */
  function undersellAdvice(listed, s, nowMs) {
    const sellAt = Number(s && s.sellAt);
    const have = Number(listed);
    if (!(sellAt > 0) || !(have > sellAt)) return null;
    const vs = vsCheapest(sellAt, s.market, nowMs);
    if (vs.gapPct == null) return null; // none / stale / nobody / unclear
    const cheapest = Number(s.market && s.market.cheapest);
    const target = cheapest - 1;
    if (!(target >= sellAt * 1.02)) return null;
    if (s.floor != null && target < Number(s.floor)) return null;
    return { cheapest, target };
  }
  /**
   * 0.8.41: where a trader's name links. Their Torn id when we have it; otherwise Torn's
   * look-up-by-name profile link — a Torn Exchange seller name is the player's Torn name, and
   * the server has no id for a trader it has never seen. Null with neither.
   */
  function traderProfileUrl(buyer) {
    const id = Number(buyer && buyer.playerId);
    if (Number.isInteger(id) && id > 0) return `https://www.torn.com/profiles.php?XID=${id}`;
    const name = String((buyer && buyer.name) || "").trim();
    return /^[A-Za-z0-9_-]{1,20}$/.test(name) ? `https://www.torn.com/profiles.php?NID=${encodeURIComponent(name)}` : null;
  }
  function traderOver(buyers, sellAt, otherBuyers) {
    const sell = Number(sellAt);
    if (!(sell > 0)) return null;
    const all = [
      ...(Array.isArray(buyers) ? buyers : []).filter((b) => b && !b.isYou).map((b) => ({ ...b, source: "w3b" })),
      ...(Array.isArray(otherBuyers) ? otherBuyers : []).filter(Boolean),
    ];
    const top = all.filter((b) => Number(b.price) > 0).sort((a, b) => b.price - a.price)[0];
    return top && top.price > sell ? { buyer: top, gap: top.price - sell, source: top.source || "w3b" } : null;
  }

  /** 0.8.8: which chip colour a verdict gets — green for the two "buy" kinds, amber for the warnings. */
  function verdictIsGreen(v) { return Boolean(v && (v.kind === "resale" || v.kind === "below_cost")); }

  /** The trade panel's money guard. */
  function moneyGuard(total, moneyInTrade) {
    if (!Number.isFinite(total) || total <= 0) return { state: "empty", diff: 0 };
    const have = Number.isFinite(moneyInTrade) ? moneyInTrade : 0;
    if (have === total) return { state: "ready", diff: 0 };
    if (have < total) return { state: "short", diff: total - have };
    return { state: "over", diff: have - total };
  }

  /** Stable fingerprint of what the other player is offering; "" when nothing is there yet. */
  function tradeSignature(items) {
    if (!Array.isArray(items) || items.length === 0) return "";
    return items.map((i) => `${i.name.toLowerCase()}×${i.qty}${i.rarity ? `★${i.rarity}` : ""}`).sort().join("|");
  }

  function compareVersions(a, b) {
    const pa = String(a || "0").split(".").map((n) => parseInt(n, 10) || 0);
    const pb = String(b || "0").split(".").map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d !== 0) return d < 0 ? -1 : 1;
    }
    return 0;
  }

  /**
   * WO-40 stock check: what one bazaar page says you hold, as trader-script `stock_snapshot`
   * wants it. `rows` are { itemId, count } read off the page; count null means Torn printed no
   * count, which on its bazaar pages means one (it never prints "x1").
   *
   * `complete` is a promise to the server that an item MISSING from `items` really is zero on
   * this page, so it is withheld when:
   *  - any row had no item id (something on the page we could not name);
   *  - the page is empty — far more often "not drawn yet" than "you own nothing";
   *  - five or more rows and not one printed count — that is our selectors missing Torn's
   *    count, not a page of singles, and would read every stack as 1.
   */
  function stockSnapshotItems(rows) {
    const totals = new Map();
    let complete = rows.length > 0;
    let counted = 0;
    for (const r of rows) {
      if (!r || !Number.isSafeInteger(r.itemId) || r.itemId <= 0) { complete = false; continue; }
      const read = Number.isSafeInteger(r.count) && r.count > 0;
      if (read) counted += 1;
      totals.set(r.itemId, (totals.get(r.itemId) || 0) + (read ? r.count : 1));
    }
    if (rows.length >= 5 && counted === 0) complete = false;
    const items = [...totals.entries()].sort((a, b) => a[0] - b[0]).map(([itemId, qty]) => ({ itemId, qty }));
    return { items, complete: complete && items.length > 0 };
  }

  /** Send a page's stock at most once per `everyMs` per page. `sentAt` is { add?, manage? } in ms. */
  /**
   * 0.8.7: a settle timer that starts on the first call and is NOT pushed back by later
   * calls while it is pending — unlike a debounce, a page that never stops changing (Torn's
   * sidebar countdowns tick every second) still gets its turn. Returns arm(fn).
   */
  function settleOnce(ms, timers) {
    const t = timers || { set: (fn, d) => setTimeout(fn, d) };
    let pending = false;
    return (fn) => {
      if (pending) return false;
      pending = true;
      t.set(() => { pending = false; fn(); }, ms);
      return true;
    };
  }

  function snapshotDue(sentAt, page, nowMs, everyMs) {
    const last = sentAt && Number(sentAt[page]);
    return !(Number.isFinite(last) && nowMs - last >= 0 && nowMs - last < everyMs);
  }

  // ---------------------------------------------------------------------------------------
  // WO-50 E: fill events. Every price this script types into a Torn box is reported to
  // trader-script `fill_event` (fire-and-forget) so the ledger can later say a sale was
  // "at your sell-list price" rather than by hand. One pass (a row Fill, FILL ALL, a $ pick,
  // Fill money) collects its fills and flushes ONCE; nothing waits on the answer.
  // ---------------------------------------------------------------------------------------

  /** Events per `fill_event` call — the server's cap. */
  const FILL_EVENT_CAP = 100;

  /** Add one fill to a pass's list. Pure: returns the list to keep (the same array when
   *  nothing was added — a bad event, a duplicate, or a full list). */
  function addFillEvent(list, itemId, price, kind, tradeId) {
    const base = Array.isArray(list) ? list : [];
    const id = Number(itemId);
    const p = Math.round(Number(price));
    if (!Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(p) || p <= 0) return base;
    if (kind !== "bazaar" && kind !== "trade") return base;
    const trade = tradeId == null ? null : Number(tradeId);
    if (trade != null && (!Number.isSafeInteger(trade) || trade <= 0)) return base;
    if (base.length >= FILL_EVENT_CAP) return base;
    const event = trade == null ? { itemId: id, price: p, kind } : { itemId: id, price: p, kind, tradeId: trade };
    if (base.some((e) => e.itemId === id && e.price === p && e.kind === kind && (e.tradeId ?? null) === trade)) return base;
    return [...base, event];
  }

  /** The `trade` fills behind one Fill money: every priced line of the trade, at its price each. */
  function tradeFillEvents(lines, tradeId) {
    let list = [];
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line || line.priceEach == null) continue;
      list = addFillEvent(list, line.itemId, line.priceEach, "trade", tradeId);
    }
    return list;
  }
  // ---------------------------------------------------------------------------------------
  // WO-48 Stocks — pure helpers (docs/trading-stocks-plan.md §5). Integer cents throughout:
  // prices have two decimals, so shares × priceCents is exact, and float maths can turn an
  // exact $1,004.00 fee into 1004.0000000001 → rounded up to 1005.
  // ---------------------------------------------------------------------------------------

  /** Torn's stock sale fee: 0.1% of the value, rounded UP to the dollar (confirmed 2026-10-28). */
  const STOCK_FEE_RATE = 0.001;

  function stockValueCents(shares, price) {
    return Number(shares) * Math.round(Number(price) * 100);
  }

  /** The fee Torn charges on a sale worth `cents`. 1,217 × $825.23 → $1,005. */
  function stockSaleFee(cents) {
    return Math.ceil(cents / 100000);
  }

  /** What Torn pays for selling `shares` at `price`: the value with cents dropped, minus the fee. */
  function stockPayout(shares, price) {
    const cents = stockValueCents(shares, price);
    return Math.floor(cents / 100) - stockSaleFee(cents);
  }

  /** Real profit of selling one lot now, after the fee, in exact cents. */
  function stockLotNetCents(shares, bought, price) {
    return stockPayout(shares, price) * 100 - stockValueCents(shares, bought);
  }

  /** The same in whole dollars, for display. MCS 5,186 @ $846.76 sold at $846.83 → −$4,029. */
  function stockLotNet(shares, bought, price) {
    return Math.round(stockLotNetCents(shares, bought, price) / 100);
  }

  /** The lowest price (two decimals) at which selling this lot loses nothing after the fee. */
  function stockBreakeven(shares, bought) {
    let cents = Math.ceil((Number(bought) / (1 - STOCK_FEE_RATE)) * 100) - 2;
    while (stockLotNetCents(shares, bought, cents / 100) < 0) cents += 1;
    return cents / 100;
  }

  /** Shares a perk needs for `increments` blocks: the first needs the requirement, each next one double the last. */
  function perkSharesFor(requirement, increments) {
    return increments > 0 ? Number(requirement) * (2 ** increments - 1) : 0;
  }

  /**
   * The verdict for one holding at `price`. `stock` is a `/v2/user/stocks` entry
   * ({ id, shares, transactions: [{ id, shares, price, timestamp }], bonus: { increment, … } }).
   * A perk held (bonus.increment ≥ 1) means the stock is not checked at all (decision 3).
   */
  function stockVerdict(stock, price) {
    const perk = Number(stock && stock.bonus && stock.bonus.increment) >= 1;
    const lots = ((stock && stock.transactions) || [])
      .map((t) => ({ id: t.id, shares: Number(t.shares), bought: Number(t.price), ts: Number(t.timestamp) }))
      .filter((l) => l.shares > 0 && l.bought > 0)
      .sort((a, b) => b.ts - a.ts || b.id - a.id)
      .map((l) => {
        const cents = stockLotNetCents(l.shares, l.bought, price);
        return { ...l, net: Math.round(cents / 100), profitable: cents > 0, breakeven: stockBreakeven(l.shares, l.bought) };
      });
    const profitable = lots.filter((l) => l.profitable);
    let run = 0;
    while (run < lots.length && lots[run].profitable) run++;
    const nearest = lots.filter((l) => !l.profitable).reduce((best, l) => (best == null || l.breakeven < best ? l.breakeven : best), null);
    return {
      perk,
      lots,
      profitableLots: profitable.length,
      profitableShares: profitable.reduce((s, l) => s + l.shares, 0),
      netIfSoldProfitable: profitable.reduce((s, l) => s + l.net, 0),
      netIfSoldAll: lots.reduce((s, l) => s + l.net, 0),
      nearestBreakeven: nearest,
      // Torn sells the NEWEST lot first when you type a count, so a typed count sells exactly the
      // profitable lots only when they are the newest ones. Otherwise: lot by lot, null here.
      newestFirstCount: profitable.length > 0 && run === profitable.length ? profitable.reduce((s, l) => s + l.shares, 0) : null,
    };
  }

  /** Selling `qty` of a perk stock: null if the perk survives, else what you'd drop to. */
  function perkWarning(stock, requirement, qty) {
    const held = Number(stock && stock.bonus && stock.bonus.increment) || 0;
    const shares = Number(stock && stock.shares) || 0;
    const req = Number(requirement);
    if (held < 1 || !(req > 0) || !(qty > 0)) return null;
    const left = Math.max(0, shares - qty);
    let after = held;
    while (after > 0 && left < perkSharesFor(req, after)) after--;
    if (after === held) return null;
    return { held, after, left, needed: perkSharesFor(req, held) };
  }

  /** Payout and real profit of selling `qty` now, taking the newest lots first as Torn does. */
  function sellPreview(stock, price, qty) {
    const lots = ((stock && stock.transactions) || [])
      .map((t) => ({ shares: Number(t.shares), bought: Number(t.price), ts: Number(t.timestamp), id: t.id }))
      .sort((a, b) => b.ts - a.ts || b.id - a.id);
    let need = Math.min(qty, lots.reduce((s, l) => s + l.shares, 0));
    let costCents = 0;
    const sold = need;
    for (const l of lots) {
      if (need <= 0) break;
      const take = Math.min(need, l.shares);
      costCents += stockValueCents(take, l.bought);
      need -= take;
    }
    if (!(sold > 0)) return null;
    const payout = stockPayout(sold, price);
    return { qty: sold, payout, fee: stockSaleFee(stockValueCents(sold, price)), net: Math.round((payout * 100 - costCents) / 100) };
  }

  /**
   * The free tiles: what everything would fetch now, the holding nearest its breakeven, perks,
   * today's move. `prices` = Map(id → price); `torn` = Map(id → `/v2/torn/stocks` entry);
   * `dayChange` = Map(id → $ change per share over the last day), may be partial.
   */
  function portfolioSummary(userStocks, prices, torn, dayChange) {
    let soldAllNow = 0;
    let gross = 0;
    let closest = null;
    let perksReady = 0;
    let nextPerk = null;
    let move = 0;
    let moveKnown = 0;
    const owned = (userStocks || []).filter((s) => Number(s.shares) > 0);
    for (const s of owned) {
      const price = prices.get(Number(s.id));
      if (!(price > 0)) continue;
      const v = stockVerdict(s, price);
      soldAllNow += v.netIfSoldAll;
      gross += v.lots.reduce((sum, l) => sum + (stockValueCents(l.shares, price) - stockValueCents(l.shares, l.bought)) / 100, 0);
      if (!v.perk && v.profitableLots === 0 && v.nearestBreakeven != null) {
        const gap = v.nearestBreakeven - price;
        if (closest == null || gap / price < closest.gap / closest.price) closest = { id: Number(s.id), price, target: v.nearestBreakeven, gap };
      }
      const b = s.bonus || {};
      if (Number(b.increment) >= 1) {
        if (b.available) perksReady++;
        else if (Number(b.frequency) > 0) {
          const days = Math.max(0, Number(b.frequency) - Number(b.progress || 0));
          if (nextPerk == null || days < nextPerk.days) {
            const t = torn && torn.get(Number(s.id));
            nextPerk = { id: Number(s.id), days, description: t && t.bonus ? t.bonus.description : null };
          }
        }
      }
      const change = dayChange && dayChange.get(Number(s.id));
      if (Number.isFinite(change)) { move += Number(s.shares) * change; moveKnown++; }
    }
    return {
      owned: owned.length,
      soldAllNow,
      gross: Math.round(gross),
      closest,
      perksReady,
      nextPerk,
      priceMove: moveKnown > 0 ? Math.round(move) : null,
      priceMoveComplete: moveKnown === owned.length,
    };
  }


  // ---------------------------------------------------------------------------------------
  // WO-66: deal alerts — pure helpers
  // ---------------------------------------------------------------------------------------

  /** How often the deal list is asked for (the server also rotates its live checks per 5 min). */
  const DEALS_POLL_MS = 5 * 60_000;
  /**
   * 0.8.39: where the deals panel opens — beside the sidebar eye you clicked, not pinned to the
   * top-right corner where Torn stacks its chat windows (it covered an open chat). `eye` is the
   * eye's box on screen ({ left, top, right, bottom, width, height }), `vw`/`vh` the window,
   * `w` the panel width. Null (keep the stylesheet's spot) when the eye isn't on screen or the
   * window is phone-sized, where the panel is a bottom sheet.
   */
  function sheetSpot(eye, vw, vh, w) {
    if (!eye || !(eye.width > 0) || !(eye.height > 0) || !(vw > 600)) return null;
    const gap = 8;
    let left = eye.right + gap;
    if (left + w > vw - gap) left = eye.left - gap - w; // no room on the right: open to the left
    left = Math.max(gap, Math.min(left, vw - gap - w));
    const top = Math.max(gap, Math.min(eye.top, vh - 200)); // keep at least the header on screen
    return { left: Math.round(left), top: Math.round(top), maxHeight: Math.round(vh - top - gap) };
  }
  /** 0.8.37: a tab that is asking right now marks the shared copy; other tabs wait this long. */
  const DEALS_CLAIM_MS = 45_000;
  /**
   * 0.8.37: may this tab ask for deals now? `shared` is the copy every Torn tab shares
   * ({ at, claimAt, locked }), read fresh — each tab used to go by its own memory, so two open
   * tabs each polled every 5 minutes, and both could start at the same moment.
   */
  function dealsPollDue(shared, now, force, lockedRecheckMs) {
    if (force) return true;
    const st = shared || {};
    if (now - (Number(st.claimAt) || 0) < DEALS_CLAIM_MS) return false; // another tab is asking
    const every = st.locked ? lockedRecheckMs : DEALS_POLL_MS;
    return now - (Number(st.at) || 0) >= every;
  }
  /**
   * 0.8.37: how long the page watcher waits before the next pass. `wait` after the latest page
   * change, but never more than `maxWait` after the FIRST change still waiting — on a page that
   * keeps changing, the plain delay restarted for ever and the pass (and its chips) never ran.
   */
  function passDelay(now, firstChangeAt, wait, maxWait) {
    const left = firstChangeAt + maxWait - now;
    return Math.max(0, Math.min(wait, left));
  }
  /** Item-market reads per poll, with the player's own key (~1 Torn call a minute). */
  const MARKET_CHECKS_PER_POLL = 4;
  /**
   * 0.8.12: an item-market deal older than this is not shown. The rotation reads
   * 4 buy-list items per 5-minute poll, so with ~100 items a sold-out listing
   * stayed on the Deals panel for up to two hours (blazebugg's Resupply Box,
   * 2026-11-08). Shown deals are now re-checked first; this is the backstop.
   */
  const MARKET_DEAL_MAX_AGE_MS = 15 * 60_000;
  /** A non-subscriber is asked again this often (subscribing unlocks without a reinstall). */
  const LOCKED_RECHECK_MS = 6 * 3600_000;

  /** The pages the trading modules (and Price check) run on — everything else only gets alerts. */
  function isTradingPage(loc) {
    const path = String(loc.pathname || "");
    return routeFor(loc) != null || path === "/item.php";
  }

  // 0.8.38: which page changes are worth a pass. The watcher sees every node Torn adds or
  // removes; most of that is the sidebar's bars and timers, the chat and the header redrawing
  // themselves, and none of it holds a listing, a trade or a bazaar row. Our own UI and Chain
  // Watch's panel (which redraws every second) never counted either.
  const WATCH_OURS = ".totr, [data-totr-ui], #tocw, [id^='tocw-']";
  const WATCH_NOISE = "#sidebarroot, #sidebar, #chatRoot, #header-root";
  /** "ours" | "noise" | "page" for one changed node's parent. A node we can't place is "page". */
  function changeKind(target) {
    if (!target || typeof target.closest !== "function") return "page";
    if (target.closest(WATCH_OURS)) return "ours";
    if (target.closest(WATCH_NOISE)) return "noise";
    return "page";
  }
  /** True when at least one change happened in the page itself — the only kind that wakes a pass. */
  function passWorthy(records) {
    for (const r of records || []) if (changeKind(r && r.target) === "page") return true;
    return false;
  }

  function dealKey(deal) {
    return `${deal.source || "bazaar"}:${deal.itemId}:${deal.price}`;
  }

  function unseenDeals(deals, seen) {
    const set = seen instanceof Set ? seen : new Set(seen || []);
    return (deals || []).filter((d) => !set.has(dealKey(d)));
  }

  /** Cheapest item-market listing at/under the buy price, from Torn's itemmarket listings. */
  function itemMarketDealFor(item, listings) {
    if (!item || !Number.isFinite(item.buyPrice) || item.buyPrice <= 0) return null;
    let best = null;
    let qtyUnder = 0;
    for (const l of listings || []) {
      const price = Number(l.price);
      const qty = Number(l.amount ?? l.quantity) || 1;
      if (!Number.isFinite(price) || price <= 1 || price > item.buyPrice) continue;
      qtyUnder += qty;
      if (!best || price < best) best = price;
    }
    if (best == null) return null;
    return {
      source: "market", itemId: item.itemId, name: item.name, buyPrice: item.buyPrice, price: best,
      qtyUnder, sellerId: null, sellerName: null,
      underPct: Math.round(((item.buyPrice - best) / item.buyPrice) * 1000) / 10,
    };
  }

  /** 0.8.14 (WO-93 B): bazaars the strip asks for, and how many it shows before "+N more". */
  const STRIP_ASK = 20;
  const STRIP_SHOW = 5;
  /** 0.8.15: how long the strip waits before saying the answer is slow and offering Retry. */
  const STRIP_SLOW_MS = 8000;

  /**
   * 0.8.14 (WO-93 B): which strip cards show. Five by default; all of them once the player
   * opened "+N more". `hidden` is what the button offers.
   */
  function stripCards(list, showAll) {
    const all = Array.isArray(list) ? list : [];
    if (showAll || all.length <= STRIP_SHOW) return { shown: all, hidden: 0 };
    return { shown: all.slice(0, STRIP_SHOW), hidden: all.length - STRIP_SHOW };
  }

  /** 0.8.14: the strip header's count — "5 cheapest bazaars", or "cheapest bazaars 5 of 20". */
  function stripCountLabel(shown, total) {
    return total > shown ? `· cheapest bazaars ${shown} of ${total}` : `· ${total} cheapest bazaar${total === 1 ? "" : "s"}`;
  }

  /**
   * 0.8.14 (WO-93 C): what an item is FOR, from Overseer (Torn's item type + effect text).
   * Fulgrim sold all his Jemmys and needed one for Burglary — OC and crime items keep one back.
   */
  const ITEM_USES = ["oc", "crime", "use", "gear", "set", "none"];
  const USE_LABEL = { oc: "Used in OC", crime: "Crime tool", use: "Use it", gear: "Gear", set: "Set / museum", none: "No use" };
  const USE_SHORT = { oc: "OC", crime: "crime tool", use: "use it", gear: "gear", set: "set", none: "no use" };
  const USE_HINT = {
    oc: "Torn lists this item for an organized crime role — keep one.",
    crime: "Torn's item text names a crime this helps or unlocks (Burglary, Larceny …) — keep one.",
    use: "Something you use up: drugs, boosters, medical, energy drinks, candy, alcohol, books.",
    gear: "Weapons, armor and clothing.",
    set: "Plushies, flowers and artifacts — sets and the museum.",
    none: "Torn gives this item no use: safe to sell anywhere.",
  };
  function usesOf(value) {
    if (!Array.isArray(value)) return [];
    return ITEM_USES.filter((u) => value.includes(u));
  }
  function keepsOne(uses) { return usesOf(uses).some((u) => u === "oc" || u === "crime"); }
  /** How many of `held` the Add page may list: one fewer for OC / crime items. */
  function keepQty(held, uses, reserve) {
    const n = Number.isFinite(held) && held > 0 ? Math.floor(held) : 0;
    return Math.min(keepsOne(uses) ? Math.max(0, n - 1) : n, reserveQty(n, reserve));
  }
  /**
   * 0.8.44 (WO-106): a "keep" count saved on the site's Sell list (e.g. the insurance
   * reserve) — Fill and FILL QTY never list below it, "List anyway" included. Only what
   * you hold above it is listed.
   */
  function reserveQty(held, reserve) {
    const n = Number.isFinite(held) && held > 0 ? Math.floor(held) : 0;
    const k = Number.isFinite(Number(reserve)) && Number(reserve) > 0 ? Math.floor(Number(reserve)) : 0;
    return Math.max(0, n - k);
  }
  /** 0.8.25: the "keep 1" switch per item — a saved list of item ids it is switched OFF for. */
  function keepOffIds(value) { return new Set((Array.isArray(value) ? value : []).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0)); }
  function toggleKeepOff(value, itemId) {
    const ids = keepOffIds(value);
    const id = Number(itemId);
    if (ids.has(id)) ids.delete(id); else ids.add(id);
    return [...ids].sort((a, b) => a - b);
  }
  /**
   * 0.8.25: Manage — hide the Fill button and the status pill when the listed price already IS
   * the sell-list price (Fill would type the same number). Near misses keep their Fill button.
   */
  function priceMatches(listed, sellAt) {
    const a = Number(listed), b = Number(sellAt);
    return Number.isFinite(a) && Number.isFinite(b) && a > 1 && a === Math.round(b);
  }
  /** Does a row pass the Show filter? `null` = All; rows without data always pass. */
  function matchesUse(uses, filter) { return filter == null || uses == null || usesOf(uses).includes(filter); }

  /** 0.8.14 (WO-93 A): a remembered strip height worth reserving (px), else null. */
  function stripMinHeight(value) {
    const n = Math.round(Number(value));
    return Number.isFinite(n) && n >= 60 && n <= 600 ? n : null;
  }

  /** 0.8.13: a saved minimum discount, or 0 (every deal) when it isn't one of the choices. */
  function dealMinOf(value) {
    const n = Number(value);
    return DEAL_MIN_OPTIONS.includes(n) ? n : 0;
  }

  /**
   * 0.8.13: players read the Deals badge as "% under market value" and asked why a 0.3% deal
   * showed. A deal is anything at or under YOUR price; this lets them ask for a bigger gap.
   * Hidden deals are counted, never silently lost.
   */
  function splitDealsByMin(deals, minPct) {
    const min = dealMinOf(minPct);
    const shown = [];
    const hidden = [];
    for (const d of deals || []) {
      if (!d) continue;
      if (min <= 0 || (Number(d.underPct) || 0) >= min) shown.push(d);
      else hidden.push(d);
    }
    return { shown, hidden };
  }

  /** 0.8.13: the Deals badge says what the % is measured against. */
  function dealBadge(underPct) {
    const pct = Number(underPct) || 0;
    if (pct <= 0) return "at your price";
    const shown = pct >= 10 ? Math.round(pct) : Math.round(pct * 10) / 10;
    return `${shown}% under your price`;
  }

  /** Server bazaar deals + the script's own item-market deals, biggest discount first. */
  function mergeDeals(bazaarDeals, marketDeals, watched) {
    const onList = new Set((watched || []).map((w) => w.itemId));
    const out = [
      ...(bazaarDeals || []).map((d) => ({ ...d, source: "bazaar" })),
      ...(marketDeals || []).filter((d) => d && onList.has(d.itemId)),
    ];
    return out.sort((a, b) => b.underPct - a.underPct || a.itemId - b.itemId);
  }

  /**
   * Which watched items get an item-market read this poll. 0.8.12: items whose
   * last read found a deal go FIRST (oldest read first), so a deal on the panel is
   * re-confirmed every poll; the rest of the slots continue the rotation.
   */
  function pickMarketChecks(watched, slot, n, market) {
    const list = watched || [];
    if (list.length <= n) return list.slice();
    const out = [];
    const taken = new Set();
    const showing = list
      .filter((w) => market && market[w.itemId] && market[w.itemId].deal)
      .sort((a, b) => (market[a.itemId].at || 0) - (market[b.itemId].at || 0));
    for (const w of showing) {
      if (out.length >= n) break;
      out.push(w);
      taken.add(w.itemId);
    }
    const start = ((Math.floor(slot) * n) % list.length + list.length) % list.length;
    for (let k = 0; k < list.length && out.length < n; k++) {
      const w = list[(start + k) % list.length];
      if (taken.has(w.itemId)) continue;
      out.push(w);
      taken.add(w.itemId);
    }
    return out;
  }

  /** 0.8.12: item-market deals read within MARKET_DEAL_MAX_AGE_MS — older ones may have sold. */
  function liveMarketDeals(market, nowMs, maxAgeMs) {
    const limit = maxAgeMs == null ? MARKET_DEAL_MAX_AGE_MS : maxAgeMs;
    return Object.values(market || {})
      .filter((m) => m && m.deal && Number.isFinite(m.at) && nowMs - m.at <= limit)
      .map((m) => m.deal);
  }

  function minutesAgo(iso, now) {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return "";
    const m = Math.max(0, Math.round((now - t) / 60_000));
    return m < 1 ? "just now" : `${m} min ago`;
  }

  /** Item-market rows of one item at or under the buy price (the seller list is sorted cheapest first). */
  function priceLineIndex(prices, buyPrice) {
    if (!Number.isFinite(buyPrice) || buyPrice <= 0) return -1;
    let under = 0;
    for (const p of prices) {
      if (Number.isFinite(p) && p <= buyPrice) under++;
      else break;
    }
    return under;
  }

  // ---------------------------------------------------------------------------------------
  // Storage (secrets: GM only — same rule as Chain Watch)
  // ---------------------------------------------------------------------------------------

  function gmGet(key, fallback) {
    try {
      if (typeof GM_getValue === "function") return GM_getValue(key, fallback);
    } catch { /* ignore */ }
    if (SECRET_KEYS.has(key)) return fallback;
    try {
      const raw = localStorage.getItem(key);
      return raw == null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === "function") {
        GM_setValue(key, value);
        return true;
      }
    } catch { /* ignore */ }
    if (SECRET_KEYS.has(key)) return false;
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  }

  function pdaApiKey() {
    return PDA_API_KEY && !PDA_API_KEY.includes("###") ? PDA_API_KEY.trim() : "";
  }

  // Torn PDA keeps the Overseer session between pages (0.7.15, same fix as Chain Watch
  // v0.32.1). PDA's GM storage does not survive a page load, so the session minted on one
  // Torn page was gone on the next and the script signed in again on EVERY page (~70
  // sign-ins per PDA player a day, 2026-11-02). In PDA only, the session token is mirrored
  // to page localStorage. Never the Torn key — PDA injects that fresh each load. The token
  // is identity-only (the site keeps no key), Overseer-only and lasts 12 h; the trade-off is
  // that other scripts on torn.com can read it (owner-approved for Chain Watch 2026-11-01).
  // It is tagged with a hash of the key it was minted from, so a different PDA account
  // never picks up someone else's session.
  const PDA_SESSION_MIRROR = "totr_pda_session";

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
    // 0.8.40: cached quotes hold one account's buy prices and stock — a new sign-in, a sign-out
    // or another key starts with none.
    if (value !== String(gmGet(STORE.sessionToken, "") || "").trim()) quoteShared.set({});
    const ok = gmSet(STORE.sessionToken, value);
    writePdaSession(value, prefs().tornKey);
    return ok;
  }

  // 0.8.40: the two shared caches, read from storage once per page and written back shortly
  // after a change (one write for a burst of answers).
  function sharedCache(storeKey) {
    let mem = null;
    let timer = null;
    const all = () => {
      if (!mem) { const raw = gmGet(storeKey, {}); mem = raw && typeof raw === "object" ? raw : {}; }
      return mem;
    };
    const set = (next) => {
      mem = next;
      if (timer || !IS_BROWSER) { if (!IS_BROWSER) gmSet(storeKey, mem); return; }
      timer = setTimeout(() => { timer = null; gmSet(storeKey, mem); }, 400);
    };
    return { all, set };
  }
  const quoteShared = sharedCache(STORE.quoteCache);
  /** Fresh cached light quotes for `ids` (Map itemId → quote). */
  function cachedQuotes(ids) { return sellCacheGet(quoteShared.all(), ids, Date.now(), QUOTE_CACHE_MS); }
  function rememberQuotes(items) { quoteShared.set(sellCachePut(quoteShared.all(), items, Date.now(), QUOTE_CACHE_CAP)); }
  const lowShared = sharedCache(STORE.imLowCache);
  /** { at, low } for an item-market low read under IM_LOW_TTL_MS ago, by any part of the script. */
  function cachedImLow(itemId) { return lowCacheGet(lowShared.all(), itemId, Date.now(), IM_LOW_TTL_MS); }
  function rememberImLow(itemId, listings) { lowShared.set(lowCachePut(lowShared.all(), itemId, itemMarketLowFrom(listings), Date.now())); }

  function prefs() {
    const tornKey = String(gmGet(STORE.tornKey, "") || "").trim() || pdaApiKey();
    return {
      tornKey,
      sessionToken: String(gmGet(STORE.sessionToken, "") || "").trim() || readPdaSession(tornKey),
      dealPct: clampPct(gmGet(STORE.dealPct, DEFAULT_DEAL_PCT), DEFAULT_DEAL_PCT, 100),
      dealMin: dealMinOf(gmGet(STORE.dealMin, 0)),
      ignored: new Set((gmGet(STORE.ignored, []) || []).map(Number).filter(Number.isSafeInteger)),
      sellMode: sellModeOf(gmGet(STORE.sellMode, null)),
    };
  }

  // ---------------------------------------------------------------------------------------
  // Requests — GM_xmlhttpRequest or Torn PDA only; never page fetch (keeps the session private)
  // ---------------------------------------------------------------------------------------

  function httpError(message, status) {
    const err = new Error(message);
    err.status = status;
    return err;
  }

  function parseHttpJson(status, text, url) {
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      throw httpError(`Non-JSON response from ${url}`, status);
    }
    if (status < 200 || status >= 300) {
      throw httpError(parsed && typeof parsed.error === "string" ? parsed.error : `Request failed (${status})`, status);
    }
    return parsed;
  }

  async function requestJson(url, options = {}) {
    const method = options.method || "GET";
    const headers = withRegion(url, options.headers || {});
    const data = options.body == null ? undefined : JSON.stringify(options.body);
    if (typeof window.PDA_httpPost === "function" && typeof window.PDA_httpGet === "function") {
      const res = method === "POST" ? await window.PDA_httpPost(url, headers, data || "") : await window.PDA_httpGet(url, headers);
      return parseHttpJson(Number(res?.status ?? res?.statusCode ?? 200), String(res?.responseText ?? res?.body ?? ""), url);
    }
    if (typeof GM_xmlhttpRequest !== "function") {
      throw new Error("This script needs Tampermonkey (or Torn PDA).");
    }
    return new Promise((resolve, reject) => {
      // 0.8.15: a request must ALWAYS settle. Some script managers never call back on a
      // cancelled or stalled request (no onabort, timeout ignored), which left the Bazaars strip
      // on its loading cards for good — so a timer of our own backs the manager's timeout.
      const ms = options.timeout || 20000;
      let settled = false;
      const settle = (fn, value) => { if (settled) return; settled = true; clearTimeout(guard); fn(value); };
      const guard = setTimeout(() => settle(reject, new Error(`Timed out calling ${url}`)), ms + 5000);
      GM_xmlhttpRequest({
        method, url, headers, data, timeout: ms,
        onload: (res) => {
          try { settle(resolve, parseHttpJson(res.status, res.responseText, url)); } catch (e) { settle(reject, e); }
        },
        onerror: () => settle(reject, new Error(`Network error calling ${url}`)),
        ontimeout: () => settle(reject, new Error(`Timed out calling ${url}`)),
        onabort: () => settle(reject, new Error(`Request cancelled calling ${url}`)),
      });
    });
  }

  async function connect() {
    const { tornKey } = prefs();
    if (!tornKey) throw httpError("No Torn API key saved in this script yet — pick \"Set Torn API key\" in the Tampermonkey menu (or open Price check on any item) and paste a Limited key.", 401);
    const res = await requestJson(`${FUNCTIONS_URL}/connect-torn-key`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}` },
      body: { apiKey: tornKey, persist: false },
    });
    if (!res || typeof res.sessionToken !== "string") throw new Error("The site did not return a session.");
    saveSessionToken(res.sessionToken);
    return res.sessionToken;
  }

  async function callTrader(action, body = {}, retried = false) {
    let token = prefs().sessionToken;
    if (!token) token = await connect();
    const send = (timeout) => requestJson(`${FUNCTIONS_URL}/trader-script`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", apikey: ANON_KEY, Authorization: `Bearer ${ANON_KEY}`,
        "X-Session-Token": token,
      },
      body: { action, ...body },
      timeout,
    });
    try {
      if (!RETRY_READS.has(action)) return await send();
      // 0.8.18: a read that hasn't answered in 10 s was lost on the way; ask once more now.
      try { return await send(FIRST_TRY_MS); } catch (err) { if (!isTimeoutError(err)) throw err; }
      return await send();
    } catch (err) {
      if (err && err.status === 401 && !retried && prefs().tornKey) {
        saveSessionToken("");
        await connect();
        return callTrader(action, body, true);
      }
      throw err;
    }
  }

  // Runtime half of the fill events: collect during a pass, flush once it settles.
  const FILL_FLUSH_MS = 400;
  const fillQueue = { list: [], timer: null, off: false };
  function noteFill(itemId, price, kind, tradeId) {
    if (fillQueue.off) return;
    fillQueue.list = addFillEvent(fillQueue.list, itemId, price, kind, tradeId);
    clearTimeout(fillQueue.timer);
    fillQueue.timer = setTimeout(flushFills, FILL_FLUSH_MS);
  }
  function noteFills(events) {
    for (const e of Array.isArray(events) ? events : []) noteFill(e.itemId, e.price, e.kind, e.tradeId);
  }
  function flushFills() {
    const events = fillQueue.list;
    fillQueue.list = [];
    if (!events.length || fillQueue.off) return;
    // Fire and forget: a lost batch costs one "sold at your price" stamp, never a fill.
    callTrader("fill_event", { events }).catch((err) => {
      if (/Unknown action/i.test(String(err && err.message))) fillQueue.off = true;
    });
  }

  // ---------------------------------------------------------------------------------------
  // DOM helpers — text only, never innerHTML for anything that came from outside
  // ---------------------------------------------------------------------------------------

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : String(v));
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return node;
  }

  /** Fill a React-controlled input so Torn's form sees it. Refuses empty / NaN / negative. */
  function setNativeValue(input, value) {
    if (!input) return false;
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return false;
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    const text = String(Math.round(n));
    // Torn's bazaar pages are older React plus a jQuery money widget (tornInputMoney) that keeps a
    // hidden twin input; fire the full key/input/change/blur set so both pick the value up.
    try { input.focus({ preventScroll: true }); } catch (_) { /* detached */ }
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "0" }));
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "0" }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const twin = input.classList && input.classList.contains("input-money")
      ? input.parentElement && input.parentElement.querySelector("input[type='hidden'].input-money, input[type='hidden'][name='price']")
      : null;
    if (twin && twin !== input) { setter.call(twin, text); twin.dispatchEvent(new Event("change", { bubbles: true })); }
    input.dispatchEvent(new Event("blur"));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    return true;
  }

  /** Empty a Torn input the same way setNativeValue fills one (events + money-widget twin). */
  function clearNativeValue(input) {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    try { input.focus({ preventScroll: true }); } catch (_) { /* detached */ }
    input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Backspace" }));
    setter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Backspace" }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const twin = input.classList && input.classList.contains("input-money")
      ? input.parentElement && input.parentElement.querySelector("input[type='hidden'].input-money, input[type='hidden'][name='price']")
      : null;
    if (twin && twin !== input) { setter.call(twin, ""); twin.dispatchEvent(new Event("change", { bubbles: true })); }
    input.dispatchEvent(new Event("blur"));
    input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  }

  function copyText(text) {
    try {
      if (typeof GM_setClipboard === "function") { GM_setClipboard(String(text), "text"); return true; }
    } catch { /* fall through */ }
    try { navigator.clipboard.writeText(String(text)); return true; } catch { return false; }
  }

  const CSS = `
  .totr{font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;color:#e6ebf2;background:#11161f;border:1px solid #2f3b4d;border-radius:10px;margin:10px 0;overflow:hidden}
  .totr-head{padding:12px 14px;border-bottom:1px solid #232c3a;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
  .totr-title{font-size:18px;font-weight:800;flex-basis:100%}
  .totr-pill{display:inline-flex;align-items:center;height:20px;padding:0 9px;border-radius:10px;font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;background:#1a2230;color:#9aa7b8}
  .totr-pill--warn{background:#3a2a0f;color:#f0b54a}.totr-pill--ok{background:#0f3324;color:#5fe0a6}.totr-pill--info{background:#16263f;color:#8ab8ff}.totr-pill--danger{background:#3d1419;color:#ff7b7b}
  .totr-body{padding:10px 14px;display:flex;flex-direction:column;gap:10px}
  .totr-row{display:grid;grid-template-columns:1fr 60px 120px 130px;gap:8px;align-items:center;padding:5px 0;border-bottom:1px solid #1b2330}
  .totr-row--unpriced{color:#f0a6ff}
  .totr-num{font-variant-numeric:tabular-nums;text-align:right}
  .totr-btn{font:inherit;font-weight:600;color:#e6ebf2;background:#161d28;border:1px solid #3a475b;border-radius:6px;height:32px;padding:0 12px;cursor:pointer}
  .totr-btn--primary{background:#e23b3b;border-color:#e23b3b;color:#fff}
  .totr-actions{display:flex;gap:8px;flex-wrap:wrap}
  .totr-muted{color:#9aa7b8;font-size:12px}
  .totr-error{color:#f08a8a}
  .totr-receipts{display:flex;flex-direction:column;gap:8px;padding-top:10px;border-top:1px solid #232c3a}
  .totr-receipts a{color:#8ab8ff;word-break:break-all}
  .totr-msg{padding:8px 10px;background:#0b0e13;border:1px solid #2f3b4d;border-radius:6px;white-space:pre-line;color:#c9d2de}
  .totr-chip{display:inline-block;white-space:nowrap;margin-left:6px;padding:1px 6px;border-radius:4px;font:700 11px system-ui,sans-serif}
  .totr-chip--ok{background:#0f3324;color:#5fe0a6}.totr-chip--warn{background:#3a2a0f;color:#f0c674}.totr-chip--low{background:#2a1430;color:#f0a6ff}.totr-chip--dim{background:#1a2230;color:#9aa7b8}
  .totr-mini{white-space:nowrap;font:700 11px system-ui,sans-serif;color:#e6ebf2;background:#161d28;border:1px solid #3a475b;border-radius:5px;height:24px;padding:0 8px;cursor:pointer;margin-left:6px}
  .totr-bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0;padding:8px 10px;background:#11161f;border:1px solid #2f3b4d;border-radius:8px;font:13px system-ui,sans-serif;color:#e6ebf2}
  .totr-card{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:6px 10px;border-radius:7px;background:#161d28;border:1px solid #232c3a;color:#e6ebf2;text-decoration:none;font-size:13px}
  .totr-card-line{display:flex;gap:6px;align-items:baseline;white-space:nowrap}
  .totr-card-name{color:#9fc3ff;max-width:120px;overflow:hidden;text-overflow:ellipsis}
  .totr-card--skel{width:128px;height:46px;box-sizing:border-box;background:#141a24;border-color:#1e2633;justify-content:center}
  .totr-skel-bar{display:block;height:9px;border-radius:4px;background:#222b39}
  .totr-mini--more{align-self:stretch;height:auto;min-height:24px;border-color:#4c8dff;color:#cfe0ff;margin-left:0}
  .totr-card--under{border-color:#4c8dff;box-shadow:inset 0 0 0 1px #4c8dff}
  .totr-chip--buy{background:#16263f;color:#cfe0ff;box-shadow:0 0 0 1px #4c8dff}
  .totr-mode{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
  .totr-mode-btn{font:600 12px system-ui,sans-serif;color:#e6ebf2;background:#161d28;border:1px solid #3a475b;border-radius:6px;height:28px;padding:0 12px;cursor:pointer}
  .totr-mode-btn--on{background:#e23b3b;border-color:#e23b3b;color:#fff}
  .totr-total{font-size:24px;font-weight:800;font-variant-numeric:tabular-nums}
  .totr-mv{margin-left:6px;font:600 11px system-ui,sans-serif;color:#9aa7b8;white-space:nowrap}
  .totr-bz{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;margin-left:6px;font:12px system-ui,sans-serif}
  /* 0.8.20 (WO-86): Manage rows are one fixed two-line block that lines up row to row —
     [Fill $X] [status] [$] over one muted line (paid · profit · free · uses).
     No "· floor" word there: the purple Fill border and pink profit already say it. */
  .totr-bz--manage{display:inline-grid;grid-template-columns:auto auto 22px;grid-template-areas:"fill state dollar" "sub sub sub";justify-content:end;align-items:center;column-gap:5px;row-gap:2px;margin-left:4px;white-space:nowrap;vertical-align:middle;max-width:100%}
  .totr-bz--manage > .totr-mini,.totr-bz--manage > .totr-muted{grid-area:fill;justify-self:end}
  .totr-bz--manage .totr-mini{height:20px;margin-left:0}
  .totr-bz--manage .totr-dollar{grid-area:dollar;height:20px;width:22px}
  .totr-bz--manage .totr-bz-state{grid-area:state;display:inline-block;width:56px;box-sizing:border-box;text-align:center;font-size:11px;line-height:16px;border:1px solid #3a475b;border-radius:9px}
  .totr-bz--manage .totr-bz-state:empty{display:none}
  /* 0.8.25: price already matches → no Fill, no pill; the row shows only $ and the muted line. */
  .totr-bz [data-totr-fill][hidden]{display:none !important}
  .totr-bz--manage .totr-bz-state--ok{border-color:#2f6b52}.totr-bz--manage .totr-bz-state--warn{border-color:#7a6431}.totr-bz--manage .totr-bz-state--info{border-color:#2f4f7a}.totr-bz--manage .totr-bz-state--low{border-color:#6b3f7a}
  .totr-bz-sub{grid-area:sub;justify-self:end;max-width:100%;overflow:hidden;text-overflow:ellipsis;font-size:11px;line-height:12px;color:#8f9aab}
  .totr-bz-sub .totr-bz-paid{color:#8f9aab}.totr-bz-sub .totr-bz-profit{font-weight:600}.totr-bz-sub .totr-bz-sub--free{color:#6fdc8c}
  /* Torn's own Details content (weapon stats on temporary weapons) drew over the item name once the block sat there. */
  [data-totr-details] > :not([data-totr-ui]){display:none !important}
  .totr-mini--floor{border-color:#c77dd8}
  .totr-mini--cached{border-style:dashed;opacity:.85}
  .totr-mini:disabled{opacity:.45;cursor:not-allowed}
  .totr-vs{font:700 11px system-ui,sans-serif;padding:1px 5px;border-radius:9px;border:1px solid #3a475b;white-space:nowrap;color:#9aa7b8}
  .totr-vs--competitive{color:#5fe0a6;border-color:#2f6b52}.totr-vs--above{color:#f0c674;border-color:#7a6431}.totr-vs--far_above{color:#ff8a80;border-color:#7a3a35}
  .totr-dollar{font:800 13px system-ui,sans-serif;color:#f5c518;background:#0b0e13;border:1px solid #3a475b;border-radius:5px;width:26px;height:24px;cursor:pointer;padding:0}
  .totr-bz-profit{font-weight:700;color:#5fe0a6;white-space:nowrap}.totr-bz-profit--floor{color:#e2a6ef}.totr-bz-profit--loss{color:#ff8a8a}.totr-bz-paid{color:#c9d2de;white-space:nowrap}
  .totr-maxline{display:block;font-size:11px;color:#9ca3af;margin-top:2px;white-space:nowrap}
  .totr-use{display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:700;white-space:nowrap;background:#262b33;color:#c9d1dc}.totr-use--oc{background:#2a1430;color:#f0a6ff}.totr-use--crime{background:#3a2a0f;color:#f0c674}.totr-use--use{background:#0f3324;color:#5fe0a6}.totr-use--gear{background:#16263f;color:#cfe0ff}.totr-use--set{background:#1d2a2a;color:#8fe3e3}
  .totr-keep{font:700 11px system-ui,sans-serif;color:#f0c674;white-space:nowrap;background:none;border:0;padding:0;cursor:pointer}
  .totr-keep--off{color:#8f9aab;text-decoration:line-through}
  /* 0.8.25: what an item is for, as small colour squares; the key is the Show bar up top. */
  .totr-sq{display:inline-block;width:9px;height:9px;border-radius:2px;vertical-align:middle;flex:none;background:#6b7280}
  .totr-sq--oc{background:#d77ff0}.totr-sq--crime{background:#f0c674}.totr-sq--use{background:#5fe0a6}.totr-sq--gear{background:#6fa3ff}.totr-sq--set{background:#8fe3e3}.totr-sq--none{background:#6b7280}
  .totr-sqs{display:inline-flex;gap:3px;align-items:center;vertical-align:middle}
  .totr-under{display:flex;gap:6px;align-items:center;margin-top:1px;font:11px/12px system-ui,sans-serif;white-space:nowrap}
  .totr-usebar .totr-sq{margin-right:5px}
  .totr-usebar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:6px 0;font:12px system-ui,sans-serif;color:#9aa7b8}
  .totr-usebar button{font:700 11px system-ui,sans-serif;border-radius:12px;padding:3px 9px;background:#161d28;border:1px solid #3a475b;color:#c9d1dc;cursor:pointer}
  .totr-usebar button[aria-pressed="true"]{background:#16263f;border-color:#4c8dff;color:#cfe0ff}
  .totr-free{display:inline-block;padding:1px 6px;border-radius:4px;font-size:10px;font-weight:700;letter-spacing:.05em;white-space:nowrap}.totr-free--free{background:#10321f;color:#6fdc8c}.totr-free--unknown{background:#2a2f3a;color:#9ca3af}
  .totr-bz-state{font-weight:700;white-space:nowrap}.totr-bz-state--ok{color:#5fe0a6}.totr-bz-state--warn{color:#f0c674}.totr-bz-state--info{color:#8ab8ff}.totr-bz-state--low{color:#e2a6ef}
  .totr-hlink{font:700 12px Arial,sans-serif;letter-spacing:.06em;color:#ccc;background:transparent;border:0;padding:0 8px;cursor:pointer;text-decoration:none}
  .totr-hage{color:#9aa7b8;font-weight:400;letter-spacing:.03em}
  .totr-hlink--ok{color:#8bc34a}.totr-hlink--qty{color:#7fb2ff}.totr-hlink--warn{color:#f0c674}.totr-hlink--clear{color:#e57373}
  .totr-hlink--muted{color:#9aa7b8;cursor:default}
  li.totr-deal{position:relative;outline:2px solid #4c8dff;outline-offset:-2px}
  li.totr-flip{position:relative;outline:2px dashed #5fe0a6;outline-offset:-2px}
  .totr-dealchip--flip{color:#082217;background:#5fe0a6;border-color:#5fe0a6}
  .totr-dealchip{position:absolute;top:4px;left:4px;z-index:2;font:700 10px/1.5 system-ui,sans-serif;color:#cfe0ff;background:#16263f;border:1px solid #4c8dff;border-radius:4px;padding:0 5px;pointer-events:none;white-space:nowrap}.totr-hlink:disabled{color:#777;cursor:default}
  .totr-bzline{font:12px system-ui,sans-serif;color:#9aa7b8;margin:6px 0}
  .totr-pick-pop{position:absolute;z-index:99999;width:380px;margin:0;box-shadow:0 18px 44px rgba(0,0,0,.65)}
  .totr-rules{width:420px}
  .totr-rules-body{display:flex;flex-direction:column;gap:10px;padding:12px 14px}
  .totr-rules-body p{margin:0}
  .totr-rules-card{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border:1px solid #2c3546;border-radius:8px;background:#1c2230}
  .totr-rules-over{color:#ff8a80}.totr-rules-under{color:#8ec5ff}
  .totr-rules-line{display:flex;align-items:center;flex-wrap:wrap;gap:5px;font-size:13px}
  .totr-rules-num{height:28px;box-sizing:border-box;border:1px solid #3a475b;border-radius:5px;background:#0d1118;color:#fff;text-align:center;font:13px system-ui,sans-serif}
  .totr-rules-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
  .totr-rules-foot a{margin-right:auto}
  .totr-rules-msg{padding:0 14px 10px;font-size:12px}
  .totr-pick-head{display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:1px solid #232c3a}
  .totr-pick-head strong{flex:1;font-size:15px}
  .totr-pick-x{font:700 13px system-ui,sans-serif;color:#c9d2de;background:transparent;border:0;width:28px;height:28px;cursor:pointer}
  .totr-pick-list{display:flex;flex-direction:column;gap:6px;padding:10px 12px}
  .totr-pick{display:flex;align-items:center;gap:10px;text-align:left;font:13px system-ui,sans-serif;color:#e6ebf2;background:#161d28;border:1px solid #2f3b4d;border-radius:7px;padding:0 12px;min-height:40px;cursor:pointer}
  .totr-pick--main{background:#0f2a1f;border-color:#2f6b4f}.totr-pick:disabled{opacity:.6;cursor:default}
  .totr-pick-label{flex:1}.totr-pick-profit{min-width:56px;text-align:right;font-weight:700;color:#5fe0a6}.totr-pick-profit--floor{color:#e2a6ef}
  .totr-pick-trader{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 12px 0;padding:8px 10px;border-radius:7px;border:1px solid #2f6b4f;background:#0f2a1f;font-size:12px;color:#c9d2de}.totr-pick-trader strong{color:#5fe0a6}.totr-pick-trader[hidden]{display:none}
  input[data-totr-price="filled"]{border-color:#7cb342!important;box-shadow:0 0 0 1px #7cb342!important}
  input[data-totr-price="over"]{border-color:#e23b3b!important;box-shadow:0 0 0 1px #e23b3b!important;color:#ff8a80!important}
  input[data-totr-price="under"]{border-color:#4a9fe8!important;box-shadow:0 0 0 1px #4a9fe8!important;color:#8ec5ff!important}
  .totr-dollar--alert{color:#fff;background:#b3261e;border-color:#e23b3b;box-shadow:0 0 0 1px #e23b3b}
  .totr-pick-issue{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:8px 12px 0;padding:8px 10px;border-radius:7px;border:1px solid #7a3a35;background:#2a1215;font-size:12px;color:#e6ebf2}.totr-pick-issue strong{color:#ff8a80}
  .totr-pick-issue--fine{border-color:#2f4f7a;background:#101a2b}.totr-pick-issue--fine strong{color:#8ab8ff}
  .totr-pick-trader a{color:#5fe0a6}.totr-pick-trader-actions{display:inline-flex;gap:8px;align-items:center;margin-left:auto}
  .totr-pick-foot{display:flex;align-items:center;gap:8px;padding:8px 12px 10px;border-top:1px solid #232c3a}
  .totr-pick-foot .totr-muted{flex:1}
  .totr-linkbtn{font:12px system-ui,sans-serif;color:#8ab8ff;background:transparent;border:0;cursor:pointer;padding:0}
  .totr-keyinput{-webkit-text-security:disc}
  .totr-pcbtn{font:12px Arial,Helvetica,sans-serif;color:#ddd;background:linear-gradient(#3a3a3a,#262626);border:1px solid #555;border-radius:4px;height:26px;padding:0 12px;cursor:pointer;white-space:nowrap}
  .totr-pcbtn:hover{color:#fff;border-color:#777}
  .totr-pcbar{display:flex;justify-content:flex-end;padding:6px 8px 0}
  .totr-pc{margin:8px}
  .totr-pc--float{position:absolute;z-index:99998;margin:0;max-height:70vh;overflow:auto;box-shadow:0 18px 44px rgba(0,0,0,.65)}
  .totr .totr-pc-h{margin:0 0 6px;padding:0;font:700 11px/1.3 Arial,Helvetica,sans-serif;letter-spacing:.07em;text-transform:uppercase;color:#66738a}
  .totr-pc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:12px}
  .totr-pc-sec{background:#161d28;border:1px solid #232c3a;border-radius:8px;padding:10px}
  .totr-pc-row{display:flex;gap:8px;align-items:baseline;padding:3px 0;border-bottom:1px solid #1b2330;font-size:12px}
  .totr-pc-row:last-child{border-bottom:0}
  .totr-pc-row .grow{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .totr-pc-row--you{color:#5fe0a6;font-weight:700}
  .totr-pc-row a{color:#9fc3ff;text-decoration:none}
  .totr-src{font:700 9px system-ui,sans-serif;letter-spacing:.06em;padding:1px 5px;border-radius:3px;background:#1a2230;color:#9aa7b8}
  .totr-src--market{background:#16263f;color:#8ab8ff}
  .totr-pc-stats{display:flex;gap:14px;flex-wrap:wrap;margin-bottom:6px;font-size:12px}
  .totr-pc-stats strong{display:block;font-size:15px;font-variant-numeric:tabular-nums}
  .totr-stk-chip{display:block;width:max-content;max-width:100%;margin:3px 0 0;padding:1px 7px;border-radius:4px;font:700 11px/1.6 system-ui,sans-serif;white-space:normal;background:#1a2230;color:#c9d2de}
  .totr-stk-chip--ok{background:#0f3324;color:#5fe0a6;box-shadow:0 0 0 1px #2f6b4f}
  .totr-stk-chip--info{background:#16263f;color:#cfe0ff}
  .totr-stk-chip--muted{background:#1a2230;color:#9aa7b8}
  .totr-stk-sell{margin:8px 0;padding:10px 12px;display:flex;flex-direction:column;gap:6px;align-items:flex-start}
  .totr-stk-warn{border:1px solid #a8762a;border-radius:6px;padding:8px 10px;color:#e6ebf2}
  .totr-stk-warn strong{color:#f0c674;display:block}
  .totr-stk-pos{color:#5fe0a6;font-weight:700}.totr-stk-neg{color:#ff8a8a;font-weight:700}.totr-stk-buy{color:#8ab8ff;font-weight:700}
  .totr-stk-periods{margin-left:auto;display:flex;border:1px solid #3a475b;border-radius:7px;overflow:hidden}
  .totr-stk-period{font:600 12px system-ui,sans-serif;min-height:32px;padding:0 12px;border:0;border-left:1px solid #3a475b;background:#161d28;color:#c9d2de;cursor:pointer}
  .totr-stk-period:first-child{border-left:0}.totr-stk-period--on{background:#e23b3b;color:#fff}
  .totr-stk-tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}
  .totr-stk-tile{background:#161d28;border:1px solid #232c3a;border-radius:8px;padding:10px 12px;display:flex;flex-direction:column;gap:3px;min-width:0}
  .totr-stk-tile--ok{border-color:#2f6b4f}.totr-stk-tile--bad{border-color:#6b2f36}.totr-stk-tile--warn{border-color:#6b5a2f}
  .totr-stk-tile--locked{border-style:dashed;border-color:#3a475b;gap:6px}
  .totr-stk-tile a{color:#8ab8ff;font-weight:700}
  .totr-stk-label{font-size:10px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;color:#9aa7b8}
  .totr-stk-value{font-size:20px;font-weight:800;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
  .totr-stk-tile--ok .totr-stk-value{color:#5fe0a6}.totr-stk-tile--bad .totr-stk-value{color:#ff8a8a}
  .totr-stk-details summary{cursor:pointer;color:#c9d2de;font-weight:600;padding:4px 0}
  .totr-stk-hrow{display:grid;grid-template-columns:56px 110px 90px minmax(0,1fr);gap:8px;padding:4px 0;border-bottom:1px solid #1b2330;font-size:12px}
  .totr-stk-hrow--ok{color:#5fe0a6}
  .totr-stk-trades{overflow-x:auto}
  .totr-stk-trades h4{margin:4px 0 6px;font-size:11px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;color:#66738a}
  .totr-stk-trow{display:grid;grid-template-columns:86px 40px 48px 84px 84px 72px 120px minmax(90px,1fr);gap:8px;padding:5px 0;border-bottom:1px solid #1b2330;font-size:12px;min-width:640px}
  .totr-stk-trow--head{color:#9aa7b8;font-size:10px;font-weight:700;letter-spacing:.05em;text-transform:uppercase}
  .totr-stk-trow--sell{background:#0f1f19}
  .totr-eye{position:relative;display:inline-flex;align-items:center;justify-content:center;width:100%;height:100%;cursor:pointer;background:transparent;border:0;padding:0}
  .totr-eye img{width:18px;height:18px;display:block}
  .totr-eye--live img{border-radius:50%;box-shadow:0 0 0 2px #ff3b45}
  .totr-badge{position:absolute;right:-7px;top:-6px;min-width:14px;height:14px;padding:0 3px;box-sizing:border-box;border-radius:7px;background:#3ecf8e;color:#06210f;font:700 9px/14px system-ui,sans-serif;text-align:center;border:1px solid #222;pointer-events:none}
  .totr-fab{position:fixed;left:58px;bottom:76px;z-index:2147483646;width:46px;height:46px;border-radius:23px;border:2px solid #e23b3b;background:#11161f;color:#e6ebf2;font:800 20px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.5)}
  .totr-fab .totr-badge{right:-4px;top:-4px;min-width:20px;height:20px;font-size:11px;line-height:20px;border-radius:10px;border:2px solid #1a1a1a}
  .totr-sheet{position:fixed;z-index:2147483647;right:12px;top:80px;width:360px;max-height:calc(100vh - 100px);display:flex;flex-direction:column;background:#0b0e13;border:1px solid #2f3b4d;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.6);color:#e6ebf2;font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
  @media (max-width:600px){.totr-sheet{left:0;right:0;top:auto;bottom:0;width:auto;max-height:70vh;border-radius:16px 16px 0 0}}
  .totr-sheet-head{display:flex;align-items:center;gap:8px;padding:8px 10px 8px 12px;background:#11161f;border-bottom:1px solid #232c3a}
  .totr-sheet-head img{width:20px;height:20px}
  .totr-sheet-title{font-weight:800;letter-spacing:.04em;flex:1}
  .totr-sheet-x{width:40px;height:36px;border:0;background:transparent;color:#9aa7b8;font:700 16px system-ui,sans-serif;cursor:pointer}
  .totr-sheet-refresh{width:36px;height:36px;border:0;background:transparent;color:#9aa7b8;font:700 18px system-ui,sans-serif;cursor:pointer;line-height:1}
  .totr-sheet-refresh:hover,.totr-sheet-x:hover{color:#e6ebf2}
  .totr-sheet-refresh[disabled]{cursor:default;color:#5f6b7c;animation:totr-spin 1s linear infinite}
  @keyframes totr-spin{to{transform:rotate(360deg)}}
  .totr-sheet-tabs{display:grid;grid-template-columns:1fr 1fr;margin:10px 12px 0;border:1px solid #2f3b4d;border-radius:9px;overflow:hidden}
  .totr-sheet-tab{min-height:38px;border:0;background:#11161f;color:#9aa7b8;font:600 13px system-ui,sans-serif;cursor:pointer}
  .totr-sheet-tab--on{background:#e23b3b;color:#fff}
  .totr-sheet-body{padding:12px;display:flex;flex-direction:column;gap:8px;overflow-y:auto}
  .totr-deal-card{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid #232c3a;background:#161d28;border-radius:10px}
  .totr-deal-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
  .totr-deal-pct{font:700 11px system-ui,sans-serif;color:#06210f;background:#3ecf8e;border-radius:4px;padding:0 5px;margin-left:6px}
  .totr-min{display:flex;flex-direction:column;gap:6px}
  .totr-min-row{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}
  .totr-min-btn{min-height:36px;border:1px solid #2f3b4d;border-radius:8px;background:#11161f;color:#c3ccd8;font:600 13px system-ui,sans-serif;cursor:pointer}
  .totr-min-btn--on{border-color:#3ecf8e;background:#123224;color:#7ee2b4;font-weight:700}
  .totr-min-hidden{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;border:1px dashed #2f3b4d;border-radius:10px;color:#9aa7b8;font-size:12px}
  .totr-min-empty{display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center;padding:14px 4px}
  .totr-deal-open{min-height:40px;padding:0 14px;border-radius:8px;background:#e23b3b;color:#fff !important;text-decoration:none;font-weight:700;display:inline-flex;align-items:center}
  .totr-sheet-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px 12px;border-top:1px solid #232c3a;background:#11161f;color:#9aa7b8;font-size:12px}
  .totr-sheet-foot a,.totr-sheet-body a.totr-link{color:#8ab8ff;font-weight:600}
  .totr-lock-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:6px;color:#c9d2de}
  .totr-lock-why{padding:10px 12px;border:1px solid #232c3a;background:#161d28;border-radius:10px;color:#c9d2de}
  .totr-priceline{display:flex;align-items:center;gap:8px;margin:2px 0;font:700 11px system-ui,sans-serif;color:#ff8080;letter-spacing:.04em;list-style:none}
  .totr-priceline::before,.totr-priceline::after{content:"";flex:1;border-top:2px dashed #e23b3b}`;

  function injectCss() {
    if (document.getElementById("totr-css")) return;
    document.head.append(el("style", { id: "totr-css" }, CSS));
  }

  // ---------------------------------------------------------------------------------------
  // Modules
  // ---------------------------------------------------------------------------------------

  const modules = {};

  const BAD_KEY_RE = /rejected that API key|exactly as generated|does not allow basic account info|Full-access Torn key/i;
  function forgetKey() {
    gmSet(STORE.tornKey, "");
    saveSessionToken("");
  }
  const hasKey = () => { const p = prefs(); return Boolean(p.tornKey || p.sessionToken); };

  // The Torn key box. A real password field makes Chrome (and password managers) offer to
  // save the key as a password on every Torn page, so it is a plain text box, masked with
  // CSS where the browser supports it, and marked "not a login" for the common managers.
  function keyInput() {
    return el("input", {
      type: "text", class: "totr-keyinput", placeholder: "Your Torn API key (Limited is enough)",
      autocomplete: "off", autocorrect: "off", autocapitalize: "off", spellcheck: "false",
      "data-lpignore": "true", "data-1p-ignore": "true", "data-bwignore": "true", "data-form-type": "other",
      style: "flex:1;min-width:180px;height:32px;border-radius:6px;border:1px solid #2f3b4d;background:#0b0e13;color:#e6ebf2;padding:0 8px",
    });
  }

  // One-time key entry for panels other than the trade window (which has its own).
  // Stored in Tampermonkey's private storage only; tornoverseer.com keeps no copy.
  function keyEntry(onSaved, error) {
    const input = keyInput();
    const msg = el("div", { class: "totr-error" }, error || "");
    const save = () => {
      const key = input.value.trim();
      if (!key) return;
      if (!gmSet(STORE.tornKey, key)) { msg.textContent = "This browser's script manager can't store secrets — use Tampermonkey."; return; }
      saveSessionToken("");
      onSaved();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
    return el("div", null,
      error ? msg : null,
      el("div", { class: "totr-muted" }, "Connect once with your Torn API key (Limited is enough — never a Full key). It stays in Tampermonkey's private storage; tornoverseer.com keeps no copy. Every Overseer panel on Torn uses it from then on."),
      el("div", { class: "totr-actions" }, input, el("button", { class: "totr-btn totr-btn--primary", type: "button", onclick: save }, "Connect")),
      error ? null : msg);
  }

  // 0.8.16 (Xnappum's feedback): set or change the key from the Tampermonkey menu, so a new
  // player doesn't have to find a trade or a Price check first. One entry, one dialog.
  /** What the key dialog says about the key the script holds now. */
  function keyStatusLabel(storedKey, pdaKey) {
    const stored = String(storedKey || "").trim();
    if (stored) return `A key is saved (ends …${stored.slice(-4)}).`;
    if (String(pdaKey || "").trim()) return "Using the key Torn PDA provides.";
    return "No key saved yet.";
  }

  let rerunPage = () => {};
  function openKeyDialog() {
    if (!IS_BROWSER) return;
    document.getElementById("totr-keydlg")?.remove();
    const close = () => { overlay.remove(); document.removeEventListener("keydown", onEsc, true); };
    const onEsc = (e) => { if (e.key === "Escape") close(); };
    const status = el("div", { class: "totr-muted" }, keyStatusLabel(gmGet(STORE.tornKey, ""), pdaApiKey()));
    const msg = el("div", { class: "totr-muted" });
    const input = keyInput();
    let busy = false;
    const save = async () => {
      const key = input.value.trim();
      if (!key || busy) return;
      if (!gmSet(STORE.tornKey, key)) { msg.className = "totr-error"; msg.textContent = "This browser's script manager can't store secrets — use Tampermonkey."; return; }
      saveSessionToken("");
      busy = true; msg.className = "totr-muted"; msg.textContent = "Checking the key with Overseer…";
      try {
        await connect();
        input.value = "";
        status.textContent = keyStatusLabel(key, "");
        msg.className = "totr-muted"; msg.textContent = "Connected — every Overseer panel on Torn uses this key now.";
        rerunPage();
      } catch (err) {
        const text = (err && err.message) || String(err);
        if (BAD_KEY_RE.test(text)) { forgetKey(); status.textContent = keyStatusLabel("", pdaApiKey()); }
        msg.className = "totr-error"; msg.textContent = text;
      } finally {
        busy = false;
      }
    };
    const remove = () => {
      forgetKey();
      status.textContent = keyStatusLabel("", pdaApiKey());
      msg.className = "totr-muted"; msg.textContent = "Key removed from this script.";
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); save(); } });
    const box = el("div", { class: "totr", style: "width:min(440px,calc(100vw - 24px));margin:0;box-shadow:0 10px 30px rgba(0,0,0,.6)" },
      el("div", { class: "totr-head" }, el("div", { class: "totr-title" }, "Overseer Trading — Torn API key")),
      el("div", { class: "totr-body" },
        status,
        el("div", { class: "totr-muted" }, "Limited is enough — never a Full key. It stays in Tampermonkey's private storage; tornoverseer.com keeps no copy."),
        el("div", { class: "totr-actions" }, input, el("button", { class: "totr-btn totr-btn--primary", type: "button", onclick: save }, "Save")),
        msg,
        el("div", { class: "totr-actions" },
          el("button", { class: "totr-btn", type: "button", onclick: remove }, "Remove key"),
          el("button", { class: "totr-btn", type: "button", onclick: close }, "Close"))));
    const overlay = el("div", { id: "totr-keydlg", "data-totr-ui": "1", style: "position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.55);display:flex;align-items:flex-start;justify-content:center;padding-top:12vh" }, box);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    document.addEventListener("keydown", onEsc, true);
    document.body.append(overlay);
    input.focus();
  }

  function registerMenu() {
    // Tampermonkey / Violentmonkey only — Torn PDA has no script menu (and injects its own key).
    if (typeof GM_registerMenuCommand !== "function") return;
    try { GM_registerMenuCommand("Set Torn API key", openKeyDialog); } catch { /* menu unavailable */ }
  }

  // --- Trade window (TS-2) ----------------------------------------------------------------
  modules.trade = (() => {
    // VERIFY: selectors from TornW3B Trading Companion v2.8.0 / Torn Exchange Helper v1.1.4.
    const SEL = {
      container: "#trade-container",
      anchor: "#trade-container .trade-cont",
      partnerItems: ".user.right .cont li.color2 ul.desc li",
      itemName: ".name.left",
      myMoney: ".user.left .cont li.color1 ul.desc li .name.left",
      partnerName: ".user.right .title-black",
      partnerLink: "#trade-container .log a[href*='XID=']",
      moneyInput: "input.input-money",
    };
    let state = { tradeId: null, result: null, error: null, loading: false, requestSeq: 0 };

    function readItems(root) {
      const out = [];
      for (const li of root.querySelectorAll(SEL.partnerItems)) {
        const nameEl = li.querySelector(SEL.itemName);
        if (!nameEl) continue;
        // First text node only: other scripts (TornTools) append "$value" spans.
        const first = Array.from(nameEl.childNodes).find((n) => n.nodeType === 3 && n.textContent.trim());
        const own = Array.from(nameEl.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ");
        const parsed = parseItemNode(first ? first.textContent : nameEl.textContent, own);
        if (!parsed || /^no items/i.test(parsed.name)) continue;
        // getAttribute, not className: an SVG element's className is not a string.
        const glow = [li, ...li.querySelectorAll("[class*='glow-']")].map((n) => n.getAttribute("class") || "").join(" ");
        const rarity = rarityFromClasses(glow);
        out.push(rarity ? { ...parsed, rarity } : parsed);
      }
      return out;
    }

    function readMoney(root) {
      for (const node of root.querySelectorAll(SEL.myMoney)) {
        const v = parseMoney(node.textContent);
        if (v != null) return v;
      }
      return 0;
    }

    /** The element's own text (direct text nodes only), falling back to the first word of textContent. */
    function ownText(node) {
      let out = "";
      for (const child of node.childNodes) if (child.nodeType === 3) out += child.textContent;
      out = out.trim();
      return out || String(node.textContent || "").trim().replace(/\s*Hide item values.*$/i, "");
    }
    function readPartner(root) {
      const link = root.querySelector(SEL.partnerLink);
      const m = link && link.getAttribute("href").match(/XID=(\d+)/);
      const nameEl = root.querySelector(SEL.partnerName);
      // 0.7.2: the title cell also holds the "Hide item values" checkbox label;
      // take the cell's own first text node, not every descendant's text.
      return { partnerId: m ? Number(m[1]) : undefined, partnerName: nameEl ? ownText(nameEl) : undefined };
    }

    async function price(root) {
      const items = readItems(root);
      const sig = tradeSignature(items);
      const seq = ++state.requestSeq;
      state.loading = true; state.error = null; render(root);
      try {
        const res = await callTrader("price_trade", { tradeId: state.tradeId, items, ...readPartner(root) });
        if (seq !== state.requestSeq) return; // a newer request superseded this one
        state.result = res;
        state.resultSig = sig;
        if (res && res.receipts) state.receipts = { ...(state.receipts || {}), ...Object.fromEntries(Object.entries(res.receipts).filter(([, v]) => v)) };
      } catch (err) {
        if (seq !== state.requestSeq) return;
        state.error = err.message || String(err);
        // A key Torn refused is useless: forget it so the key box comes back.
        if (BAD_KEY_RE.test(state.error)) forgetKey();
      } finally {
        if (seq === state.requestSeq) { state.loading = false; render(root); }
      }
    }

    function render(root) {
      const anchor = root.querySelector(SEL.anchor);
      if (!anchor) return;
      let panel = document.getElementById("totr-trade");
      if (!panel) {
        panel = el("div", { id: "totr-trade", class: "totr" });
        anchor.after(panel);
      }
      const r = state.result;
      const guard = moneyGuard(r ? r.total : 0, readMoney(root));
      const pills = [el("span", { class: "totr-pill totr-pill--warn" }, "Buying"), el("span", { class: "totr-pill" }, `v${VERSION} beta`)];
      if (guard.state === "ready") pills.unshift(el("span", { class: "totr-pill totr-pill--ok" }, "Ready"));
      if (r && r.total >= BIG_TRADE_TOTAL) pills.push(el("span", { class: "totr-pill totr-pill--danger", title: `This trade is ${fmtMoney(r.total)}. Take the cash out of the bank right before you add it, so it isn't sitting on you to be mugged.` }, "Big cash trade"));

      const body = el("div", { class: "totr-body" });
      const p = prefs();
      if (!p.tornKey && !p.sessionToken) {
        // First run: one-time key entry. Stored in Tampermonkey's private storage only.
        const input = keyInput();
        if (state.error) body.append(el("div", { class: "totr-error" }, state.error));
        body.append(
          el("div", { class: "totr-muted" }, "Connect once with your Torn API key. It stays in Tampermonkey's private storage; tornoverseer.com keeps no copy."),
          el("div", { class: "totr-actions" }, input,
            el("button", { class: "totr-btn totr-btn--primary", type: "button", onclick: () => {
              const key = input.value.trim();
              if (!key) return;
              state.error = null;
              if (!gmSet(STORE.tornKey, key)) { state.error = "This browser's script manager can't store secrets — use Tampermonkey."; render(root); return; }
              price(root);
            } }, "Connect")));
        panel.replaceChildren(el("div", { class: "totr-head" }, ...pills, el("div", { class: "totr-title" }, "Overseer Trade")), body);
        return;
      }
      if (state.loading) body.append(el("div", { class: "totr-muted" }, "Pricing from your Overseer pricelist…"));
      if (state.error) body.append(el("div", { class: "totr-error" }, state.error));
      if (r && Array.isArray(r.lines)) {
        for (const line of r.lines) {
          const rowEl = el("div", { class: "totr-row" + (line.priceEach == null ? " totr-row--unpriced" : "") },
            el("span", null, line.name,
              line.itemId ? el("button", { class: "totr-mini", type: "button", title: "Price check", onclick: () => modules.priceCheck.toggle(line.itemId, rowEl, { name: line.name }) }, "Check") : null,
              line.itemId ? el("a", { class: "totr-mini", href: itemPageUrl(line.itemId), target: "_blank", rel: "noopener", style: "display:inline-flex;align-items:center;text-decoration:none", title: "Open this item's page on Overseer" }, "Full page") : null),
            el("span", { class: "totr-num" }, line.qty),
            el("span", { class: "totr-num" }, line.priceEach == null ? (line.reason === "ranked" ? "ranked — price it" : "not on list") : fmtMoney(line.priceEach) + (line.priceSource === "unpublished" ? " · not on TE/W3b yet" : "")),
            el("span", { class: "totr-num" }, fmtMoney(line.lineTotal)));
          body.append(rowEl);
        }
        if (r.unpriced > 0) body.append(el("div", { class: "totr-row--unpriced" }, `${r.unpriced} item(s) aren't priced — they stay out of the total.`));
        if (!state.loading && fillMoneyBlocked(state, tradeSignature(readItems(root)))) {
          body.append(el("div", { class: "totr-error" }, state.error
            ? "This total is from the last successful pricing and may be out of date — Re-price before adding money."
            : "The items changed since this total was worked out — Re-price before adding money."));
        }
        body.append(el("div", null,
          el("div", { class: "totr-muted" }, "Total to pay"),
          el("div", { class: "totr-total" }, fmtMoney(r.total)),
          el("div", { class: "totr-muted" }, guard.state === "short" ? `Add ${fmtMoney(guard.diff)}` : guard.state === "over" ? `${fmtMoney(guard.diff)} too much in trade` : guard.state === "ready" ? "Money matches — press Torn's Accept when happy." : "")));
        body.append(el("div", { class: "totr-actions" },
          r.total > 0 && guard.state !== "ready" && !fillMoneyBlocked(state, tradeSignature(readItems(root)))
            ? el("button", { class: "totr-btn totr-btn--primary", type: "button", onclick: () => fillMoney(root, r.total) }, "Fill money")
            : null,
          el("button", { class: "totr-btn", type: "button", onclick: () => copyText(r.total) }, "Copy total"),
          el("button", { class: "totr-btn", type: "button", onclick: () => price(root) }, "Re-price"),
          el("button", { class: "totr-btn", type: "button", onclick: () => { forgetKey(); state.result = null; render(root); } }, "Change key")));
        if (r.total > 0) body.append(renderReceipts(root));
      } else if (!state.loading) {
        if (!tradeSignature(readItems(root))) body.append(el("div", { class: "totr-muted" }, "Waiting for the other player to add items…"));
        body.append(el("button", { class: "totr-btn totr-btn--primary", type: "button", onclick: () => price(root) }, "Price this trade"));
      }
      panel.replaceChildren(
        el("div", { class: "totr-head" }, ...pills, el("div", { class: "totr-title" }, "Overseer Trade")),
        body);
    }

    // --- Receipts (TS-3) ------------------------------------------------------------------
    // TE: made from the browser with TE's own helper endpoints (TE links "TE Trading Helper"
    // from its site); Overseer then records it. W3b: made by the Overseer server. Both, every
    // trade, because each site only lists traders who keep making receipts on it.
    let me = null;
    async function whoAmI() {
      if (me) return me;
      const res = await callTrader("hello", { scriptVersion: VERSION });
      if (!res || !res.player || !res.player.id) throw new Error("Overseer didn't say who you are.");
      me = { id: Number(res.player.id), name: String(res.player.name || "") };
      return me;
    }

    function receiptLines() {
      return (state.result ? state.result.lines : []).filter((l) => l.priceEach != null);
    }

    // TE files a receipt under the `owner_user_id` it is given — and that id is
    // TE's own, not Torn's. TE Helper learns it from `/new_extension_get_prices`
    // (the response carries `buyer_id`) before it submits; 0.7.0–0.7.5 sent the
    // Torn player id instead, so every receipt the script made was real but
    // filed under nobody (confirmed 2026-10-29: nCnMC97zBQ absent from the
    // trader's list, never collected, never counted for "active").
    async function teBuyerId(self, partner, lines) {
      const res = await requestJson("https://tornexchange.com/new_extension_get_prices", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: {
          items: lines.map((l) => l.name),
          quantities: lines.map((l) => l.qty),
          user_name: self.name,
          seller_name: partner.partnerName || "",
        },
      });
      const id = res && (res.buyer_id ?? res.buyerId ?? (res.buyer && res.buyer.id));
      const n = Number(id);
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error("TE didn't recognise your account — is your Torn name registered on Torn Exchange?");
      return n;
    }

    async function makeTeReceipt(partner) {
      const self = await whoAmI();
      const lines = receiptLines();
      const buyerId = await teBuyerId(self, partner, lines);
      const res = await requestJson("https://tornexchange.com/new_create_receipt", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: {
          owner_username: self.name,
          owner_user_id: buyerId,
          seller_username: partner.partnerName || "",
          prices: lines.map((l) => l.priceEach),
          item_quantities: lines.map((l) => l.qty),
          item_names: lines.map((l) => l.name),
          trade_id: state.tradeId,
        },
      });
      try { console.info("[Overseer Trading] TE receipt response keys:", Object.keys(res || {}).join(", ")); } catch { /* ignore */ }
      const id = res && (res.receipt_id || res.receiptId);
      if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) throw new Error("TE didn't return a receipt.");
      const te = {
        platform: "te",
        receiptId: String(id),
        url: `https://tornexchange.com/receipt/${id}`,
        message: [res.trade_message, res.tradeMessage, res.message].find((m) => typeof m === "string" && m.trim()) || null,
        total: Number.isSafeInteger(Number(res.total)) ? Number(res.total) : null,
      };
      // Overseer remembers it per trade. If the server half isn't live yet, keep going.
      try {
        await callTrader("record_receipt", {
          tradeId: state.tradeId, ...te, partnerId: partner.partnerId, partnerName: partner.partnerName,
          lines: lines.map((l) => ({ itemId: l.itemId ?? null, name: l.name, qty: l.qty, priceEach: l.priceEach })),
        });
      } catch (err) { te.note = "Saved on TE; Overseer couldn't record it yet."; }
      return te;
    }

    async function makeW3bReceipt(partner) {
      const res = await callTrader("create_w3b_receipt", {
        tradeId: state.tradeId, partnerId: partner.partnerId, partnerName: partner.partnerName, lines: state.result.lines,
      });
      const r = res && res.receipt;
      if (!r || typeof r.url !== "string" || !/^https:\/\/weav3r\.dev\//.test(r.url)) throw new Error("W3b didn't return a receipt.");
      return { ...r, totalsMatch: res.totalsMatch, diff: res.diff };
    }

    async function makeReceipts(root) {
      if (state.receiptBusy) return;
      state.receiptBusy = true; state.receiptErrors = {}; render(root);
      const partner = readPartner(root);
      state.receipts = state.receipts || {};
      const jobs = [];
      if (!state.receipts.te) jobs.push(makeTeReceipt(partner).then((x) => { state.receipts.te = x; }, (e) => { state.receiptErrors.te = e.message || String(e); }));
      if (!state.receipts.w3b) jobs.push(makeW3bReceipt(partner).then((x) => { state.receipts.w3b = x; }, (e) => {
        state.receiptErrors.w3b = /unknown|action/i.test(e.message || "") ? "W3b receipts arrive with the next Overseer server update." : (e.message || String(e));
      }));
      await Promise.all(jobs);
      rememberReceipts(state.tradeId, state.receipts);
      state.receiptBusy = false; render(root);
    }

    // Local copy per trade so a reload never makes a second TE receipt for the same trade.
    // (Overseer's own record replaces this once the server half is live.) Pruned after 2 days.
    function rememberReceipts(tradeId, rc) {
      if (!tradeId || !rc) return;
      const all = gmGet("totr_receipts", {}) || {};
      const cutoff = Date.now() - 2 * 86_400_000;
      for (const [k, v] of Object.entries(all)) if (!v || v.at < cutoff) delete all[k];
      all[tradeId] = { at: Date.now(), te: rc.te || null, w3b: rc.w3b || null };
      gmSet("totr_receipts", all);
    }
    function recalledReceipts(tradeId) {
      const all = gmGet("totr_receipts", {}) || {};
      const v = all[tradeId];
      return v ? { te: v.te, w3b: v.w3b } : null;
    }

    function putInComment(text) {
      const box = document.querySelector("#postTradeMessage, textarea[name*='comment' i], input[name*='comment' i], .trade-comment input, .trade-comment textarea"); // VERIFY
      if (!box) return false;
      const proto = box instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(box, String(text).slice(0, 155));
      box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new Event("change", { bubbles: true }));
      box.focus();
      return true;
    }

    /** Our own short message when neither platform sent one (fits Torn's 155-char comment). */
    function defaultMessage(rc) {
      const link = (rc.te && rc.te.url) || (rc.w3b && rc.w3b.url);
      if (!link || !state.result) return null;
      const n = receiptLines().reduce((a, l) => a + l.qty, 0);
      return `Thanks! ${n} item${n === 1 ? "" : "s"} for ${fmtMoney(state.result.total)}. Receipt: ${link}`;
    }

    function renderReceipts(root) {
      const rc = state.receipts || {};
      const errs = state.receiptErrors || {};
      const box = el("div", { class: "totr-receipts" }, el("div", { class: "totr-muted" }, "Receipts"));
      const row = (label, x, err) => {
        if (x) return el("div", { class: "totr-actions" },
          el("span", { style: "min-width:110px" }, `${label} ✓`),
          el("a", { href: x.url, target: "_blank", rel: "noopener noreferrer" }, x.url.replace(/^https:\/\//, "")),
          el("button", { class: "totr-btn", type: "button", onclick: () => copyText(x.url) }, "Copy link"),
          x.note ? el("span", { class: "totr-muted" }, x.note) : null,
          x.totalsMatch === false ? el("span", { class: "totr-error" }, `W3b total differs by ${fmtMoney(Math.abs(x.diff || 0))} — check your W3b list`) : null);
        if (err) return el("div", { class: "totr-error" }, `${label}: ${err}`);
        return null;
      };
      // 0.7.1: row() is null for a receipt that does not exist yet, and the
      // native append() spells null out — "nullnull" shipped in 0.7.0.
      for (const line of [row("Torn Exchange", rc.te, errs.te), row("TornW3B", rc.w3b, errs.w3b)]) if (line) box.append(line);
      if (!rc.te && !rc.w3b && !errs.te && !errs.w3b) {
        box.append(el("div", { class: "totr-muted" }, "None yet — create them before you press Accept. A receipt is what keeps you listed on TE."));
      }
      const message = (rc.te && rc.te.message) || (rc.w3b && rc.w3b.message) || defaultMessage(rc);
      if (message) {
        box.append(el("div", { class: "totr-msg" }, message),
          el("div", { class: "totr-actions" },
            el("button", { class: "totr-btn", type: "button", onclick: () => copyText(message) }, "Copy message"),
            el("button", { class: "totr-btn", type: "button", onclick: () => putInComment(message) }, "Put in trade comment")));
      }
      if (!rc.te || !rc.w3b) {
        box.append(el("button", { class: "totr-btn totr-btn--primary", type: "button", disabled: state.receiptBusy || undefined, onclick: () => makeReceipts(root) },
          state.receiptBusy ? "Creating…" : (rc.te || rc.w3b ? "Create missing receipt" : "Create receipts")));
      }
      return box;
    }

    // On the add-money step, one click types the total in; the player presses Change.
    function fillMoney(root, total) {
      if (fillMoneyBlocked(state, tradeSignature(readItems(root)))) { render(root); return; }
      const fills = tradeFillEvents(state.result ? state.result.lines : [], state.tradeId);
      const input = document.querySelector(SEL.moneyInput);
      if (input) { if (setNativeValue(input, total)) { noteFills(fills); gmSet("totr_pending_money", null); } return; }
      // Not on the add-money step: take the player there (Torn's own link), total remembered.
      gmSet("totr_pending_money", { tradeId: state.tradeId, total, at: Date.now(), fills });
      const link = root.querySelector("a[href*='step=addmoney']"); // VERIFY
      if (link) link.click();
    }

    // --- Add items: fill the amounts picked on the site's Best trader card (0.9.5, WO-134) ----
    // The site's Trade now saves the items you ticked for that trader; here they are typed into
    // Torn's amount boxes. Nothing is pressed: you check the amounts and press Change yourself.
    // VERIFY: the Add items markup has not been captured yet — rows are found by any list item
    // holding an amount box, and matched by the item image's id or the item name.
    const fill = { key: null, pick: undefined, loading: false, filled: new Map(), notFound: [], cleared: false, hidden: false, error: null };

    function addItemRows(scope) {
      const out = [];
      for (const li of scope.querySelectorAll("li")) {
        if (li.closest("#totr-tradefill, #totr-trade")) continue;
        const input = li.querySelector("input[type='text'], input[type='number'], input[type='tel'], input:not([type])");
        if (!input || li.querySelector("li input")) continue; // the innermost row only
        const img = li.querySelector("img[src*='/items/']");
        const m = img && String(img.getAttribute("src") || "").match(/\/items\/(\d+)\//);
        const nameEl = li.querySelector(".name, .name-wrap, [class*='name']") || li;
        const parsed = parseItemLine(ownText(nameEl).replace(/\$[\d,]+.*$/, ""));
        const dataMax = Number(input.getAttribute("data-max") || input.getAttribute("max"));
        out.push({
          li, input,
          itemId: m ? Number(m[1]) : null,
          name: parsed ? parsed.name : "",
          have: Number.isFinite(dataMax) && dataMax > 0 ? dataMax : (parsed && parsed.qty > 1 ? parsed.qty : null),
        });
      }
      return out;
    }

    function clearInput(input) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }

    function renderFill(scope, partnerId) {
      let banner = document.getElementById("totr-tradefill");
      const pick = fill.pick;
      if (fill.hidden || (!pick && !fill.error)) { if (banner) banner.remove(); return; }
      if (!banner) {
        banner = el("div", { id: "totr-tradefill", class: "totr" });
        scope.prepend(banner);
      }
      const head = el("div", { class: "totr-head" }, el("span", { class: "totr-pill" }, "Overseer"), el("span", { class: "totr-pill" }, `v${VERSION} beta`));
      const body = el("div", { class: "totr-body" });
      if (fill.error) {
        body.append(el("div", { class: "totr-error" }, `Couldn't read the items you picked for this trader: ${fill.error}`));
      } else if (fill.cleared) {
        body.append(el("div", { class: "totr-muted" }, "Amounts cleared. They won't be filled again for this trade."));
      } else {
        const lines = [...fill.filled.values()];
        const units = lines.reduce((t, l) => t + l.qty, 0);
        const total = lines.reduce((t, l) => t + l.qty * (Number(l.priceEach) || 0), 0);
        body.append(el("div", { class: "totr-title" }, lines.length
          ? `Filled ${lines.length} item${lines.length === 1 ? "" : "s"} · ${units.toLocaleString("en-US")} units${total > 0 ? ` · ${fmtMoney(total)}` : ""}`
          : "None of the items you picked are on this page yet"));
        body.append(el("div", { class: "totr-muted" }, `From the items you ticked for trader [${partnerId}] on Overseer's Best trader card. Check the amounts, then press Torn's Change yourself — the script never submits the trade.`));
        const missing = pick.items.filter((p) => !fill.filled.has(p.itemId));
        if (missing.length && lines.length) body.append(el("div", { class: "totr-muted" }, `Not found on this page (try the other item tabs): ${missing.map((p) => p.name || `#${p.itemId}`).join(", ")}`));
        body.append(el("div", { class: "totr-actions" },
          lines.length ? el("button", { class: "totr-btn", type: "button", onclick: () => {
            for (const l of fill.filled.values()) if (l.input && l.input.isConnected) clearInput(l.input);
            fill.filled.clear();
            fill.cleared = true;
            renderFill(scope, partnerId);
          } }, "Clear amounts") : null,
          el("button", { class: "totr-btn", type: "button", onclick: () => { fill.hidden = true; renderFill(scope, partnerId); } }, "Hide")));
      }
      banner.replaceChildren(head, body);
    }

    async function addItemsFill(scope, tradeId) {
      const partner = readPartner(scope).partnerId || tradeTargetFor(gmGet("totr_trade_target", null), Date.now());
      if (!partner) return;
      const key = `${tradeId || "new"}:${partner}`;
      if (fill.key !== key) Object.assign(fill, { key, pick: undefined, loading: false, filled: new Map(), notFound: [], cleared: false, hidden: false, error: null });
      if (fill.pick === undefined) {
        if (fill.loading || !(prefs().tornKey || prefs().sessionToken)) return;
        fill.loading = true;
        try {
          const res = await callTrader("trade_pick", { traderId: partner });
          fill.pick = res && res.pick && Array.isArray(res.pick.items) && res.pick.items.length ? res.pick : null;
        } catch (err) {
          fill.pick = null;
          fill.error = /Unknown action/i.test(String(err && err.message)) ? null : (err && err.message) || String(err);
        } finally {
          fill.loading = false;
        }
      }
      if (fill.pick && !fill.cleared && !fill.hidden) {
        for (const row of addItemRows(scope)) {
          const p = pickForRow(row, fill.pick.items);
          if (!p) continue;
          const done = fill.filled.get(p.itemId);
          if (done && done.input === row.input && String(row.input.value) === String(done.qty)) continue;
          const qty = tradeFillQty(p.qty, row.have);
          if (qty > 0 && setNativeValue(row.input, qty)) fill.filled.set(p.itemId, { ...p, qty, input: row.input });
        }
      }
      renderFill(scope, partner);
    }

    function onRoute() {
      const { step, tradeId } = parseTradeHash(location.hash);
      // 0.9.5 (WO-134): remember who a trade is being started with, for the Add items fill.
      if (step === "start") {
        const target = parseTradeUser(location.hash);
        if (target) gmSet("totr_trade_target", { traderId: target, at: Date.now() });
      }
      const root = document.querySelector(SEL.container);
      if (isAddItemsStep(step)) {
        addItemsFill(root || document.body, tradeId).catch((err) => console.warn("[Overseer Trading]", err));
        return;
      }
      if (!root) return;
      if (step === "addmoney") {
        // Offer, don't auto-fill: one button beside Torn's input. VERIFY placement.
        const pending = pendingMoneyFor(gmGet("totr_pending_money", null), tradeId, Date.now());
        const input = document.querySelector(SEL.moneyInput);
        if (pending && input && !document.getElementById("totr-fillmoney")) {
          const which = pending.tradeId != null ? ` (trade #${pending.tradeId})` : "";
          input.after(el("button", { id: "totr-fillmoney", class: "totr-btn totr-btn--primary", type: "button", title: `Total remembered from the trade you just priced${which}`,
            onclick: (e) => {
              if (!setNativeValue(input, pending.total)) return;
              noteFills(pending.fills);
              // Used once: the next add-money page must not offer it again.
              gmSet("totr_pending_money", null);
              e.currentTarget.remove();
            } }, `Fill ${fmtMoney(pending.total)}${which}`));
        }
        return;
      }
      if (!["view", "accept", "accept2"].includes(step)) return;
      const changed = tradeId !== state.tradeId;
      if (changed) {
        state = { tradeId, result: null, error: null, loading: false, requestSeq: state.requestSeq, pricedSig: null, resultSig: null, moneySeen: null, receipts: recalledReceipts(tradeId), receiptErrors: {}, receiptBusy: false };
        // A remembered total belongs to ONE trade: drop it once a different trade is on screen.
        const pending = gmGet("totr_pending_money", null);
        if (pending && tradeId != null && pending.tradeId != null && Number(pending.tradeId) !== Number(tradeId)) gmSet("totr_pending_money", null);
      }
      // Torn fills the trade in after the page loads, and its timers tick every second. So:
      // price only once items are actually on the page, re-price when the items change, and
      // otherwise leave the panel alone (redrawing on every tick wiped the key box).
      const sig = tradeSignature(readItems(root));
      const money = readMoney(root);
      const ready = prefs().tornKey || prefs().sessionToken;
      if (ready && sig && sig !== state.pricedSig && !state.loading && !state.error && step === "view") {
        state.pricedSig = sig;
        price(root);
        return;
      }
      const panelThere = document.getElementById("totr-trade");
      if (changed || !panelThere || money !== state.moneySeen) {
        state.moneySeen = money;
        render(root);
      }
    }

    return { onRoute };
  })();

  // --- Your bazaar: sell list (WO-35 BZ-2) ------------------------------------------------
  // Prices come from the trader's Bazaar sell list on tornoverseer.com (trader-script
  // `sell_prices`): default rule → category rule → item override, never below cost + floor%.
  // The script stays thin: header links FILL ALL · FILL QTY · SETTINGS (Manage: FIX N OFF
  // TARGET), and per row [Fill $X] [$] + profit each. $ opens "pick a price". It only fills
  // boxes — you still press Torn's Add to Bazaar / Save Changes.
  modules.bazaarOwn = (() => {
    const SEL = {
      priceInput: "input[placeholder*='Price' i], input.input-money:not([type='hidden']), input[aria-label*='Price' i], input[name*='price' i]",
      qtyInput: "input[name='amount'], input[placeholder*='Qty' i], input[placeholder*='Amount' i], input[name*='amount' i], input[aria-label*='Amount' i]",
    };
    const sell = new Map();   // itemId → sell_prices answer
    const SELL_RETRY_MS = 30_000; // 0.7.4: pause after a transient sell_prices failure
    let retryAfter = 0;
    const pending = new Set();
    let lastError = null;
    let popup = null;
    const fresh = { loadedAt: null, refsAt: null }; // 0.7.11: target freshness (see targetsAge)
    const isCached = (s) => !!(s && Number.isFinite(s.cachedAt)); // 0.8.18
    let useFilter = null; // 0.8.14 (WO-93 C): the Show chips — this visit only, never a setting
    let ageTimer = null;

    function rowOf(input) {
      return input.closest("li, tr, [class*='row___'], [class*='item___'], [class*='listItem___']") || input.parentElement;
    }
    function marketValueIn(row) {
      const hit = moneyIn(row);
      return hit && hit.value > 0 ? hit : null;
    }
    /** The count Torn prints on the row, or null when there is none to read. */
    function countIn(row) {
      // Torn's Add row: <div class="item-amount qty">9</div>, and "x 9" in the name spans.
      const badge = row.querySelector(".item-amount, [class*='amount___'], [class*='quantity___']");
      const b = badge && Number(String(badge.textContent || "").replace(/[^0-9]/g, ""));
      if (b > 0) return b;
      const nameEl = row.querySelector(".name-wrap .t-hide, .name-wrap, [class*='name___']") || row;
      const m = (nameEl.textContent || "").match(/(?:^|[^A-Za-z0-9])x\s?([0-9][0-9,]*)(?![0-9])/);
      return m ? Number(m[1].replace(/,/g, "")) : null;
    }
    // A row with no printed count is a single item (Torn never prints "x1"). `held` is what
    // FILL QTY types; the stock check reads the raw `count` so it can tell "1" from "unread".
    function itemIdIn(row) {
      const img = row.querySelector("img[src*='/images/items/']");
      const m = img && img.getAttribute("src").match(/\/images\/items\/(\d+)\//);
      return m ? Number(m[1]) : null;
    }
    function rows() {
      const out = [];
      for (const input of document.querySelectorAll(SEL.priceInput)) {
        if (input.closest(".totr") || input.type === "hidden") continue;
        const row = rowOf(input);
        if (!row || out.some((r) => r.row === row)) continue;
        const mvHit = marketValueIn(row);
        const count = countIn(row);
        out.push({ row, price: input, qty: row.querySelector(SEL.qtyInput), mvNode: mvHit ? mvHit.node : null, held: count || 1, count, itemId: itemIdIn(row) });
      }
      return out;
    }
    // Torn keeps every category's list in the page and hides the ones you aren't looking at —
    // and only lets you add one category at a time — so the header links act on the open tab only.
    function shownRow(r) {
      if (!r.row.isConnected || (r.price && r.price.disabled)) return false;
      for (let n = r.row; n && n !== document.body; n = n.parentElement) {
        if (n.hidden) return false;
        const cs = getComputedStyle(n);
        if (cs.display === "none" || cs.visibility === "hidden") return false;
      }
      return true;
    }
    function isManage() { return /manage/i.test(location.hash); }
    function listedPrice(input) {
      // Torn pre-fills new Add rows with $1 — that isn't a price anyone chose, so it counts as empty.
      const n = Number(String(input.value || "").replace(/[^0-9]/g, ""));
      return Number.isFinite(n) && n > 1 ? n : null;
    }
    function cellOf(row, node, avoid) {
      let cell = node && node.parentElement;
      if (!cell || !row.contains(cell)) return null;
      while (cell.parentElement && cell.parentElement !== row && !cell.parentElement.querySelector("input")
        && !(avoid && cell.parentElement.contains(avoid))) cell = cell.parentElement;
      return cell.querySelector("input") || (avoid && cell.contains(avoid)) ? null : cell;
    }
    function nameNode(row) {
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = n.textContent.trim();
        if (t && !/\$/.test(t) && /[A-Za-z]{2}/.test(t) && !(n.parentElement && n.parentElement.closest("[data-totr-ui], button, input"))) return n;
      }
      return null;
    }
    /** The column right after Name — Torn's Details column on Manage. Found by position, not
     *  class names: climb from the name text to the cell whose parent also holds the price box,
     *  then take its next sibling, as long as that is neither the RRP nor an input cell. */
    function detailsCell(r) {
      let cell = nameNode(r.row);
      cell = cell && cell.parentElement;
      while (cell && cell.parentElement && !cell.parentElement.contains(r.price)) cell = cell.parentElement;
      for (let next = cell && cell.nextElementSibling; next; next = next.nextElementSibling) {
        if (next.querySelector("input") || (r.mvNode && next.contains(r.mvNode))) return null;
        return next;
      }
      return null;
    }
    /** Manage: Torn's Details column. Add: after the value text. */
    function placeFor(r) {
      if (isManage()) {
        const details = detailsCell(r);
        if (details) return details;
      }
      return cellOf(r.row, r.mvNode, null);
    }

    const paidText = (s) => (s && s.costEach != null && Number(s.costEach) > 0 ? `paid ${fmtMoney(Math.round(Number(s.costEach)))}` : "");
    const profitText = (s, price) => (s && s.costEach != null && price != null ? `${price - s.costEach >= 0 ? "+" : "−"}${fmtMoney(Math.abs(price - s.costEach))}` : "");

    /** Manage only: how the listed price sits against the sell-list price. */
    function stateFor(r, s) {
      // 0.9.0: Manage flags by your reprice rules (repriceVerdict + waitGate). Until a row's
      // listings arrive only the floor can flag it.
      const l = listingsById.get(r.itemId);
      const v = repriceVerdict(listedPrice(r.price), s, l ? l.listings : null, rules);
      const g = waitGate(flagSeen, r.itemId, v, l ? l.at : Date.now(), rules.waitCheck);
      if (g.changed) saveFlagSeen();
      return g.verdict;
    }


    /** 0.8.14 (WO-93 C): what Add may list — one fewer for OC / crime items, unless `all`. */
    // 0.8.25: "keep 1" switched off for this item (saved per item) lists every one.
    function keepOn(itemId) { return !keepOffIds(gmGet(STORE.keepOff, [])).has(Number(itemId)); }
    function listQty(r, all) {
      const s = sell.get(r.itemId);
      return all || !keepOn(r.itemId) ? reserveQty(r.held, s && s.keep) : keepQty(r.held, s && s.uses, s && s.keep);
    }
    function fillRow(r, price, all) {
      const s = sell.get(r.itemId);
      // 0.8.18: an automatic fill never types a sell-list price cached over 10 minutes ago.
      if (price == null && !canFillFrom(s, Date.now())) return;
      const p = price != null ? price : s && s.sellAt;
      if (p == null) return;
      // 0.8.14: never list your last OC / crime item unless asked ("List anyway").
      if (!isManage() && !listQty(r, all)) { refresh(r); return; }
      // Quantity first: Torn redraws a row when its qty changes and can drop a price typed
      // just before. Then check once more a moment later and put the price back if it was lost.
      if (r.qty && !isManage() && (all || !r.qty.value)) setNativeValue(r.qty, listQty(r, all));
      if (setNativeValue(r.price, p)) noteFill(r.itemId, p, "bazaar");
      setTimeout(() => {
        if (r.price.isConnected && listedPrice(r.price) !== Math.round(p)) setNativeValue(r.price, p);
        refresh(r);
      }, 150);
      refresh(r);
    }
    /** CLEAR: empty qty and price on the open tab, so Torn counts nothing from it. */
    function clearRow(r) {
      for (const input of [r.qty, r.price]) {
        if (!input || input.disabled) continue;
        clearNativeValue(input);
        // Torn's money box copies the last value into its grey hint; put the hint back.
        if (input === r.price && /\d/.test(input.getAttribute("placeholder") || "")) input.setAttribute("placeholder", "Price");
      }
      refresh(r);
    }
    // FILL QTY is an explicit ask: set every row to all you hold, even over a 1 already typed.
    function fillQty(r) {
      const n = listQty(r, false);
      if (r.qty && !isManage() && n && String(r.qty.value) !== String(n)) setNativeValue(r.qty, n);
    }

    function decorate(r) {
      if (!r.itemId) return;
      if (isManage() && !savedPrices.has(r.itemId)) savedPrices.set(r.itemId, listedPrice(r.price));
      const s = sell.get(r.itemId);
      if (s === undefined) return; // not loaded yet
      const stale = s && s.sellAt != null && !canFillFrom(s, Date.now());
      const key = `${r.itemId}:${s ? s.sellAt : "x"}:${isCached(s) ? (stale ? "old" : "c") : "f"}`;
      if (r.row.dataset.totr === key) { refresh(r); return; }
      r.row.querySelectorAll("[data-totr-row]").forEach((n) => n.remove());
      r.row.dataset.totr = key;
      const manage = isManage();
      const box = el("span", { class: "totr-bz" + (manage ? " totr-bz--manage" : ""), "data-totr-ui": "1", "data-totr-row": "1" });
      // 0.8.20 (WO-86): on Manage the vs-cheapest pill becomes the status tooltip and Compare
      // moves into the $ popup, so every row is the same [Fill] [status] [$] + one muted line.
      let vsTitle = "";
      if (s && s.sellAt != null) {
        const cachedTitle = isCached(s) ? `Last loaded ${agoText(Date.now() - s.cachedAt)} — Overseer didn't answer just now. ` : "";
        box.append(el("button", {
          class: "totr-mini" + (s.heldAtFloor ? " totr-mini--floor" : "") + (isCached(s) ? " totr-mini--cached" : ""), type: "button", disabled: stale, "data-totr-fill": "1",
          title: stale ? `${cachedTitle}Too old to fill — waiting for fresh prices.` : cachedTitle + (s.ruleLabel || ""),
          onclick: (e) => { const t = manage ? Number(e.currentTarget.dataset.target) : NaN; if (manage) { if (t > 0) fillRow(r, t); } else fillRow(r); },
        }, `Fill ${fmtMoney(s.sellAt)}`));
        // WO-53 MC-3: the same "vs cheapest" pill as the site's Bazaar tab, beside Fill (Add page).
        const vs = vsCheapest(s.sellAt, s.market, Date.now());
        if (vs.label && !manage) box.append(el("span", { class: `totr-vs totr-vs--${vs.band}`, title: vs.title }, vs.label));
        else if (vs.label) vsTitle = [`Sell-list price vs the cheapest bazaar: ${vs.label}`, vs.title].filter(Boolean).join(" — ");
      } else {
        box.append(el("span", { class: "totr-muted", title: (s && s.ruleLabel) || "" }, s && s.reason === "unknown_category" ? "Open the Bazaar tab on the site" : s && s.reason === "priced_by_hand" ? "Not selling" : "Priced by hand"));
      }
      box.append(el("button", { class: "totr-dollar", type: "button", "aria-label": "Quick prices", onclick: (e) => openPopup(r, e.currentTarget) }, "$"));
      box.append(el("span", { class: "totr-bz-state", "data-totr-state": "1", "data-totr-vs": vsTitle || null }));
      // 0.7.12: a loss reads red (it used to stay green with only a minus sign).
      const loss = s && s.sellAt != null && s.costEach != null && s.sellAt < s.costEach;
      const profitEl = () => el("span", { class: "totr-bz-profit" + (s && s.heldAtFloor ? " totr-bz-profit--floor" : loss ? " totr-bz-profit--loss" : "") }, s && s.sellAt != null ? `${profitText(s, s.sellAt)}${s.heldAtFloor && !manage ? " · floor" : ""}` : "");
      if (manage) {
        // 0.7.13 paid, profit, 0.8.5 (WO-85) free stock and 0.8.14 (WO-93) uses — as one muted
        // line of words; the full explanations sit in its tooltip.
        const parts = [], hints = [];
        const paid = paidText(s);
        if (paid) { parts.push(el("span", { class: "totr-bz-paid" }, paid)); hints.push("Paid: what you paid for the ones you still hold (your ledger's open lots; an average if you bought at different prices)."); }
        if (s && s.sellAt != null && profitText(s, s.sellAt)) parts.push(profitEl());
        const free = freeLabel(s && s.stock);
        if (free) { parts.push(el("span", { class: `totr-bz-sub--${free.kind}` }, free.text.toLowerCase())); hints.push(free.title); }
        // 0.8.25: uses as colour squares (the key is the Show bar up top), not words.
        const uses = usesOf(s && s.uses);
        if (uses.length) { parts.push(useSquares(uses)); for (const u of uses) hints.push(`${USE_LABEL[u]}: ${USE_HINT[u]}`); }
        if (parts.length) box.append(el("span", { class: "totr-bz-sub", title: hints.join("\n") || null }, ...parts.flatMap((p, i) => (i ? [" · ", p] : [p]))));
      } else {
        // 0.8.25: what the item is for (colour squares) and the keep 1 switch sit under the item
        // name, so the Add row stays one short line: [Fill $X] [vs] [$] profit.
        const uses = usesOf(s && s.uses);
        const under = el("div", { class: "totr-under", "data-totr-ui": "1", "data-totr-row": "1" });
        if (uses.length) under.append(useSquares(uses));
        if (s && keepsOne(s.uses)) {
          const on = keepOn(r.itemId);
          const left = keepQty(r.held, s.uses, s.keep);
          under.append(el("button", {
            type: "button", class: "totr-keep" + (on ? "" : " totr-keep--off"), "aria-pressed": String(on),
            title: on ? "Fill and FILL QTY leave one of this in your inventory (an OC role or a crime needs it). Click to list them all."
              : "Switched off: Fill lists every one, the last included. Click to keep one back again.",
            onclick: () => {
              gmSet(STORE.keepOff, toggleKeepOff(gmGet(STORE.keepOff, []), r.itemId));
              delete r.row.dataset.totr; // redraw this row with the new state
              decorate(r);
            },
          }, on ? (left ? `keep 1 · lists ${left}` : "keep 1 · not listed") : "keep 1"));
        }
        // 0.8.44: a keep count from the site's Sell list (the insurance reserve).
        if (s && Number(s.keep) > 0) {
          const left = reserveQty(r.held, s.keep);
          under.append(el("span", { class: "totr-keep", title: "Set on your Sell list on tornoverseer.com: Fill never lists below this many." },
            left ? `keeps ${Number(s.keep).toLocaleString()} · lists ${left.toLocaleString()}` : `keeps ${Number(s.keep).toLocaleString()} · not listed`));
        }
        const nameAt = nameNode(r.row);
        if (under.childNodes.length && nameAt && nameAt.parentElement) nameAt.parentElement.append(under);
        box.append(profitEl());
      }
      const spot = placeFor(r);
      if (spot && manage && spot === detailsCell(r)) spot.setAttribute("data-totr-details", "1");
      if (spot) spot.append(box); else r.price.insertAdjacentElement("afterend", box);
      if (!r.price.dataset.totrListen) { r.price.dataset.totrListen = "1"; r.price.addEventListener("input", () => refresh(r)); }
      refresh(r);
    }

    // 0.9.0: Manage's listings (other sellers per item, cheapest first) and reprice rules.
    const listingsById = new Map(); // itemId → { listings: [{ price, qty }], at }
    let listingsPending = false, listingsRetry = 0;
    let listingsWaiting = 0; // 0.9.1: items whose other-bazaar check is still in line (header notice)
    let rules = repriceRulesOf(gmGet(STORE.repriceRules, null));
    let rulesLoaded = false;
    const flagSeen = (() => { const o = gmGet(STORE.flagSeen, {}); return o && typeof o === "object" ? o : {}; })();
    let flagSaveTimer = null;
    function saveFlagSeen() {
      if (flagSaveTimer) return;
      flagSaveTimer = setTimeout(() => {
        flagSaveTimer = null;
        const cutoff = Date.now() - 3 * 86400_000;
        for (const k of Object.keys(flagSeen)) if (!(flagSeen[k] && flagSeen[k].since > cutoff)) delete flagSeen[k];
        gmSet(STORE.flagSeen, flagSeen);
      }, 500);
    }
    async function loadRules() {
      if (rulesLoaded) return;
      rulesLoaded = true;
      try {
        const res = await callTrader("reprice_rules", {});
        if (res && res.rules) { rules = repriceRulesOf(res.rules); gmSet(STORE.repriceRules, rules); }
      } catch { rulesLoaded = false; }
    }
    async function loadListings(ids, force = false) {
      if (listingsPending || (!force && Date.now() < listingsRetry)) return;
      const want = force ? ids.slice() : ids.filter((id) => { const l = listingsById.get(id); return !l || Date.now() - l.at > FLAG_WAIT_MS; });
      if (!want.length) return;
      listingsPending = true;
      listingsWaiting = want.length;
      headerLinks(rows());
      try {
        const res = await callTrader("bazaar_listings", { itemIds: want.slice(0, 120), ...(force ? { force: true } : {}) });
        listingsWaiting = res && Array.isArray(res.pending) ? res.pending.length : 0;
        for (const it of (res && res.items) || []) listingsById.set(it.itemId, { listings: it.listings || [], at: Date.parse(it.fetchedAt) || Date.now() });
        if (res && Array.isArray(res.pending) && res.pending.length) {
          listingsRetry = Date.now() + 15_000;
          const left = res.pending.slice();
          if (IS_BROWSER) setTimeout(() => { (force ? loadListings(left, true) : run()).catch(() => {}); }, 15_050);
        }
      } catch {
        listingsRetry = Date.now() + 60_000;
        listingsWaiting = 0;
      } finally {
        listingsPending = false;
      }
      for (const r of rows()) refresh(r);
      headerLinks(rows());
    }

    // 0.8.55: Torn's own "Undo changes" did nothing to prices the script typed — Torn resets its
    // copy, but the boxes kept our numbers. Manage remembers each row's price as first seen (the
    // saved one); after Torn's Undo changes runs, any box still differing gets it back. Save
    // Changes makes the current prices the new baseline.
    const savedPrices = new Map();
    function tornUndo() {
      for (const r of rows()) {
        if (!savedPrices.has(r.itemId)) continue;
        const was = savedPrices.get(r.itemId);
        if (listedPrice(r.price) === was) continue;
        if (was != null) setNativeValue(r.price, was); else clearNativeValue(r.price);
        refresh(r);
      }
      headerLinks(rows());
    }
    if (IS_BROWSER) {
      document.addEventListener("click", (e) => {
        if (!isManage() || !e.target || !e.target.closest || e.target.closest("[data-totr-ui]")) return;
        const hit = e.target.closest("a, button, span, div");
        const text = hit ? (hit.textContent || "").trim() : "";
        if (/^undo changes$/i.test(text)) setTimeout(tornUndo, 60);
        else if (/^save changes$/i.test(text)) setTimeout(() => { savedPrices.clear(); for (const r of rows()) savedPrices.set(r.itemId, listedPrice(r.price)); headerLinks(rows()); }, 60);
      }, true);
    }

    function refresh(r) {
      const tag = r.row.querySelector("[data-totr-state]");
      if (!tag) return;
      const s0 = sell.get(r.itemId);
      const manage = isManage();
      // 0.9.0: on Manage the row's button is FIX — shown only when a reprice rule flags the row
      // and there's a price to fix it to. On Add it stays Fill (your sell-list price).
      const st = manage ? stateFor(r, s0) : null;
      const fill = r.row.querySelector("[data-totr-fill]");
      if (fill && manage) {
        const show = !!(st && st.off && st.target != null);
        if (fill.hidden !== !show) fill.hidden = !show;
        const label = show ? `Fix ${fmtMoney(st.target)}` : "";
        if (show && fill.textContent !== label) { fill.textContent = label; fill.dataset.target = String(st.target); }
      }
      if (tag.textContent !== "") tag.textContent = "";
      if (tag.className !== "totr-bz-state") tag.className = "totr-bz-state";
      const dollar = r.row.querySelector(".totr-dollar");
      const alert = Boolean(st && st.off);
      if (dollar && dollar.classList.contains("totr-dollar--alert") !== alert) dollar.classList.toggle("totr-dollar--alert", alert);
      const title = st && st.off ? `${st.hint} — click for what to do` : st && st.waiting ? `Watching: ${st.hint}. Flags only if it's still like this at the next bazaar check.` : "Quick prices";
      // 0.8.23: set it only when the text changes. Torn's own tooltip takes the title away while it
      // shows; putting it back on every refresh made the browser's tooltip pop up as well (two boxes).
      if (dollar && dollar.dataset.tip !== title) { dollar.dataset.tip = title; dollar.title = title; }
      // The price box itself: red when too expensive / under the floor, blue when too cheap. A
      // data attribute, not a class: Torn's React owns the input's className.
      if (manage) {
        const look = st && st.off ? (st.kind === "under" ? "under" : "over") : "";
        if ((r.price.dataset.totrPrice || "") !== look) { if (look) r.price.dataset.totrPrice = look; else delete r.price.dataset.totrPrice; }
        const tip = st && st.off ? st.hint : "";
        if ((r.price.dataset.totrTip || "") !== tip) { r.price.dataset.totrTip = tip; if (tip) r.price.title = tip; else r.price.removeAttribute("title"); }
      }
    }

    /** 0.8.36: Manage — the Remove column's box on a row (the row's other number input). VERIFY on live Torn. */
    function removeInputOf(r) {
      return [...r.row.querySelectorAll("input")].find((x) => x !== r.price && !x.closest("[data-totr-ui]") && x.type !== "hidden" && x.type !== "checkbox" && !x.disabled) || null;
    }

    // ---- $ popup: pick a price -----------------------------------------------------------
    function closePopup() { if (popup) { popup.remove(); popup = null; } }
    function openPopup(r, anchor) {
      closePopup();
      const s = sell.get(r.itemId) || {};
      const name = (nameNode(r.row) || {}).textContent || "Item";
      const choices = [];
      if (s.sellAt != null && canFillFrom(s, Date.now())) {
        const ruleText = `Sell list (${(s.ruleLabel || "").replace(/^.*?:\s*/, "") || "your rule"})${isCached(s) ? ` · ${agoText(Date.now() - s.cachedAt)}` : ""}`;
        // 0.8.56: on Manage the fill price may be $1 under the cheapest bazaar; the list price stays a choice.
        if (s.underCheapest) {
          choices.push({ label: "$1 under the cheapest bazaar", price: s.sellAt, main: true });
          choices.push({ label: ruleText, price: s.listSellAt });
        } else choices.push({ label: ruleText, price: s.sellAt, main: true });
      }
      if (s.teMarketValue && s.teMarketValue !== s.sellAt) choices.push({ label: "TE market value", price: s.teMarketValue });
      const cheapest = { label: "Cheapest bazaar now", price: null, loading: true };
      choices.push(cheapest);
      if (s.floor != null) choices.push({ label: "Your floor (cost + %)", price: s.floor, floor: true });
      const list = el("div", { class: "totr-pick-list" });
      const head = el("div", { class: "totr-pick-head" }, el("strong", null, name.trim()),
        // 0.8.9: "paid" is the average cost of the units you STILL HOLD (open lots), not the
        // 90-day history — say how many, so it reconciles with the Price check's history card.
        el("span", { class: "totr-muted", title: s.costEach != null ? "Average cost of the units you still hold (your ledger's open lots) — the base of your floor. The Price check's \"Acquired\" median covers everything you bought in 90 days, sold or not." : undefined },
          [s.teMarketValue ? `TE MV ${fmtMoney(s.teMarketValue)}` : null, s.costEach != null ? `paid ${fmtMoney(s.costEach)}${s.onHand > 0 ? ` · ${Number(s.onHand).toLocaleString("en-US")} held` : ""}` : null].filter(Boolean).join(" · ")),
        el("button", { type: "button", class: "totr-pick-x", "aria-label": "Close", onclick: closePopup }, "✕"));
      const draw = () => {
        list.replaceChildren(...choices.map((c) => el("button", {
          type: "button", class: "totr-pick" + (c.main ? " totr-pick--main" : ""), disabled: c.price == null,
          onclick: () => { fillRow(r, c.price); closePopup(); },
        }, el("span", { class: "totr-pick-label" }, c.label),
          el("strong", null, c.price == null ? (c.loading ? "…" : "—") : fmtMoney(c.price)),
          el("span", { class: "totr-pick-profit" + (c.floor ? " totr-pick-profit--floor" : "") }, c.price == null ? "" : profitText(s, c.price)))));
      };
      draw();
      const foot = el("div", { class: "totr-pick-foot" }, el("span", { class: "totr-muted" }, "Click a price to fill it"),
        // 0.8.20 (WO-86): Compare moved here from the Manage row.
        isManage() && r.itemId ? el("a", { class: "totr-linkbtn", href: itemPageUrl(r.itemId, "sell"), target: "_blank", rel: "noopener", title: "Compare your bazaar, the best trader and the item market for this item" }, "Compare") : null,
        el("button", { type: "button", class: "totr-linkbtn", onclick: () => { closePopup(); modules.priceCheck.toggle(r.itemId, r.row.closest("li, tr") || r.row, { float: true }); } }, "Full price check"));
      // 0.8.34: a trader paying more than your sell price — sell to them by trade instead.
      const trader = el("div", { class: "totr-pick-trader", hidden: true });
      // 0.8.36: what the red $ is about — the listed price is off — and the one-click fix.
      const st = isManage() ? stateFor(r, sell.get(r.itemId)) : null;
      // 0.9.0: what the reprice rules say about this row, and its one-click fix.
      let issue = null;
      if (st && (st.off || st.waiting)) {
        const head2 = st.kind === "floor" ? "Under your floor." : st.kind === "under" ? "Too cheap." : "Too expensive.";
        issue = el("div", { class: "totr-pick-issue" + (st.waiting ? " totr-pick-issue--fine" : "") },
          el("span", null, el("strong", null, st.waiting ? `Watching — ${head2.toLowerCase()}` : head2), ` ${st.hint.replace(/^Too (expensive|cheap): /, "")}.`,
            st.waiting ? " Flags only if it's still like this at the next bazaar check." : ""),
          !st.waiting && st.target != null ? el("button", { type: "button", class: "totr-mini", onclick: () => { fillRow(r, st.target); closePopup(); } }, `Fix: fill ${fmtMoney(st.target)}`) : null);
      }
      // 0.8.42: a trader paying more is the best option on the card, so it leads.
      popup = el("div", { class: "totr totr-pick-pop", "data-totr-ui": "1", role: "dialog", "aria-label": `${name.trim()} prices` }, ...[head, trader, issue, list, foot].filter(Boolean));
      document.body.append(popup);
      const rect = anchor.getBoundingClientRect();
      popup.style.top = `${Math.round(window.scrollY + rect.bottom + 6)}px`;
      popup.style.left = `${Math.round(Math.max(8, Math.min(window.scrollX + rect.left - 120, window.scrollX + document.documentElement.clientWidth - 400)))}px`;
      callTrader("quote", { itemIds: [r.itemId] }).then((res) => {
        const q = ((res && res.items) || []).find((x) => x.itemId === r.itemId);
        const low = q && Array.isArray(q.bazaars) && q.bazaars.length ? Math.min(...q.bazaars.map((b) => b.price)) : null;
        cheapest.price = low; cheapest.loading = false; if (popup) draw();
      }).catch(() => { cheapest.loading = false; if (popup) draw(); });
      // Buyers only: no item-market read, so this costs no Torn call.
      if (s.sellAt != null) {
        callTrader("price_check", { itemId: r.itemId, itemMarket: null, itemMarketError: "not read for the $ popup" }).then((d) => {
          const t = traderOver(d && d.buyingNow && d.buyingNow.w3bRows, s.sellAt, d && d.buyingNow && d.buyingNow.otherBuyers);
          if (!t || !trader.isConnected) return;
          const who = t.buyer.name || "A trader";
          const paid = s.costEach != null ? ` · ${profitText(s, t.buyer.price)} each vs what you paid` : "";
          // 0.8.36: Manage — "Remove from bazaar" fills Torn's Remove box with what's listed; you
          // still press Save Changes. Native replaceChildren() prints a null as "null", so filter.
          const removeBox = isManage() ? removeInputOf(r) : null;
          const listedQty = r.count || r.held || 1;
          const profile = traderProfileUrl(t.buyer);
          const who2 = profile
            ? el("a", { href: profile, target: "_blank", rel: "noopener", title: "Open their Torn profile" }, el("strong", null, who))
            : el("strong", null, who);
          trader.replaceChildren(...[
            el("span", null, who2, el("strong", null, ` pays ${fmtMoney(t.buyer.price)}`), ` (${t.source === "te" ? "Torn Exchange" : t.source === "overseer" ? "Overseer trader" : "TornW3B"}) — ${fmtMoney(t.gap)} more than your sell price${paid}`),
            el("span", { class: "totr-pick-trader-actions" }, ...[
              removeBox ? el("button", { type: "button", class: "totr-mini", title: `Types ${listedQty} into Torn's Remove box — press Save Changes to take them out, then trade them`, onclick: () => { setNativeValue(removeBox, listedQty); closePopup(); } }, "Remove from bazaar") : null,
              t.buyer.playerId ? el("a", { class: "totr-linkbtn", href: `https://www.torn.com/trade.php#step=start&userID=${t.buyer.playerId}`, target: "_blank", rel: "noopener" }, "Start trade") : null,
            ].filter(Boolean)),
          ]);
          trader.hidden = false;
        }).catch(() => { /* no buyers line — the rest of the popup still works */ });
      }
    }

    // ---- header links + status line -------------------------------------------------------
    function headerEl() {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (/^\s*(Add items to your Bazaar|Manage your Bazaar)\s*$/i.test(n.textContent)) return n.parentElement;
      }
      return null;
    }
    // 0.7.11: "TARGETS 12M OLD ↻" in the header — click to ask Overseer again.
    function updateAge() {
      const node = document.getElementById("totr-hage");
      if (!node || !node.isConnected) { clearInterval(ageTimer); ageTimer = null; return; }
      let marketAt = null;
      for (const s of sell.values()) {
        const at = Date.parse((s && s.market && s.market.capturedAt) || "");
        if (Number.isFinite(at)) marketAt = marketAt == null ? at : Math.min(marketAt, at);
      }
      const a = targetsAge({ ...fresh, marketAt }, Date.now());
      node.hidden = !a.text;
      let text = a.text ? `${a.text} ↻` : "";
      if (isManage()) {
        // 0.9.3: Manage — when other bazaars were last read; click to read them again.
        let oldest = null;
        for (const l of listingsById.values()) oldest = oldest == null ? l.at : Math.min(oldest, l.at);
        const mins = oldest == null ? null : Math.max(0, Math.floor((Date.now() - oldest) / 60000));
        text = `REFRESH MARKET${mins == null ? "" : mins < 1 ? " · just now" : ` · ${mins}M AGO`} ↻`;
        node.hidden = false;
        a.title = "Read other bazaars and your sell list again, then check every row against your reprice rules.";
      }
      if (node.textContent !== text) node.textContent = text;
      node.title = a.title;
      node.classList.toggle("totr-hlink--warn", a.stale);
      if (!ageTimer && IS_BROWSER) ageTimer = setInterval(updateAge, 30_000);
    }
    /** 0.8.11: the Manage header's WORTH figure — listed prices × stock, with paid and profit when known. */
    function updateWorth(list) {
      const node = document.getElementById("totr-hworth");
      if (!node) return;
      const w = bazaarWorth(list.filter(shownRow).map((r) => {
        const s = sell.get(r.itemId);
        return { listed: listedPrice(r.price), held: r.held, costEach: s ? s.costEach : null, sellAt: s ? s.sellAt : null };
      }));
      if (!w || !w.listed) { node.hidden = true; return; }
      node.hidden = false;
      const k = (n) => fmtMoney(Math.round(n));
      const text = `WORTH ${k(w.listed)}`;
      if (node.textContent !== text) node.textContent = text;
      const lines = [`${w.items} listing${w.items === 1 ? "" : "s"} at the prices typed: ${k(w.listed)}${w.unpriced ? ` (${w.unpriced} without a price)` : ""}`];
      if (w.atTargets) lines.push(`At your sell-list targets: ${k(w.atTargets)}`);
      if (w.paid != null) lines.push(`You paid ${k(w.paid)} for this stock (ledger) · ${w.profit >= 0 ? "+" : "−"}${k(Math.abs(w.profit))} if it all sells at the prices typed`);
      node.title = lines.join("\n");
    }
    function reloadTargets() {
      // 0.9.3: on Manage this is REFRESH MARKET — your sell list AND a fresh read of other bazaars.
      if (isManage()) loadListings(rows().map((r) => r.itemId).filter(Boolean), true).catch(() => {});
      sell.clear();
      fresh.loadedAt = null;
      fresh.refsAt = null;
      retryAfter = 0;
      const node = document.getElementById("totr-hage");
      if (node) node.textContent = "LOADING…";
      run().catch(() => {});
    }
    function headerLinks(list) {
      const manage = isManage();
      // 0.9.0: FIX N = rows a reprice rule flags that a click can change; rows a too-expensive
      // flag can't move because of the floor are counted as AT FLOOR (named in the tooltip).
      const fixFor = (r) => { const st = stateFor(r, sell.get(r.itemId)); return st && st.off ? st : null; };
      const off = manage ? list.filter((r) => { const st = fixFor(r); return !!(st && st.target != null && st.target !== listedPrice(r.price)); }) : [];
      const stuck = manage ? list.filter((r) => { const st = fixFor(r); return !!(st && st.stuck); }) : [];
      const addReady = manage ? 0 : list.filter((r) => shownRow(r) && readyToFill(r)).length;
      const sig = manage ? `m${off.length}:${off.map((r) => r.itemId).join(",")}:s${stuck.map((r) => r.itemId).join(",")}:w${listingsWaiting}` : `a${addReady}`;
      // 0.8.47: rows are looked up at click time (Torn redraws its virtualized rows under us).
      const fixOff = () => { rows().filter((r) => shownRow(r)).forEach((r) => { const st = fixFor(r); if (st && st.target != null && st.target !== listedPrice(r.price)) fillRow(r, st.target); }); headerLinks(rows()); };
      const nameOf = (r) => { const s = sell.get(r.itemId); return (s && s.name) || ((r.row.textContent || "").trim().split(/\s+x\d/)[0].slice(0, 40)) || `#${r.itemId}`; };
      const stuckNote = stuck.length ? `At your floor, can't go lower: ${stuck.map(nameOf).join(", ")}` : "";
      let box = document.getElementById("totr-hlinks");
      if (box && box.isConnected && box.dataset.sig === sig) return;
      if (box) box.remove();
      const links = manage
        ? [el("button", { type: "button", class: "totr-hlink totr-hlink--warn", disabled: !off.length, title: [off.length ? `Off target: ${off.map(nameOf).join(", ")}` : "", stuckNote, "What flags a price: SETTINGS → Reprice rules"].filter(Boolean).join("\n"), onclick: fixOff }, off.length ? `FIX ${off.length} OFF TARGET` : stuck.length ? `${stuck.length} AT FLOOR` : "ALL ON TARGET")]
        // 0.9.4: PRICE FILL fills every "Ready to fill" row — Torn pre-fills the price boxes on Add
        // (its own suggestion), so "only empty rows" left most rows untouched.
        : [el("button", { type: "button", class: "totr-hlink totr-hlink--ok", title: "Type your sell-list price into every row that isn't at it yet (the Ready to fill rows)", onclick: () => rows().filter(shownRow).forEach((r) => { if (readyToFill(r) || !listedPrice(r.price)) fillRow(r); else if (r.qty && !r.qty.value && listQty(r, false)) setNativeValue(r.qty, listQty(r, false)); }) }, addReady ? `PRICE FILL ${addReady}` : "PRICE FILL"),
           el("button", { type: "button", class: "totr-hlink totr-hlink--qty", onclick: () => rows().filter(shownRow).forEach(fillQty) }, "FILL QTY"),
           el("button", { type: "button", class: "totr-hlink totr-hlink--clear", title: "Empty qty and price on this tab", onclick: () => rows().filter(shownRow).forEach(clearRow) }, "CLEAR")];
      // 0.9.1: other-bazaar checks still in line (the server reads up to 20 items a call).
      if (manage && listingsWaiting > 0) {
        links.push(el("span", { class: "totr-hlink totr-hlink--muted", role: "status", title: "FIX can only flag these once other bazaars have been checked" },
          `CHECKING BAZAARS: ${listingsWaiting} IN LINE`));
      }
      // 0.9.0: SETTINGS opens the reprice rules box (with a link to the site) instead of the site.
      links.push(el("button", { type: "button", class: "totr-hlink", "aria-haspopup": "dialog", onclick: (e) => openRulesBox(e.currentTarget) }, "SETTINGS"));
      links.unshift(el("button", { type: "button", id: "totr-hage", class: "totr-hlink totr-hage", onclick: reloadTargets }));
      // 0.8.11: "WORTH $1.2m" — what the bazaar adds up to at the prices typed (filled in by updateWorth).
      if (manage) links.unshift(el("span", { id: "totr-hworth", class: "totr-hlink totr-hage", "data-totr-ui": "1" }));
      box = el("span", { id: "totr-hlinks", "data-totr-ui": "1", "data-sig": sig }, ...links);
      const header = headerEl();
      if (header) {
        // 0.8.54: with PRICE FILL / FIX / UNDO FILL the links outgrew a narrow window, the title
        // wrapped to two lines and "Manage your" rode up out of the bar. The title now stays on one
        // line and the links wrap onto a second row inside a bar that grows to fit.
        header.style.display = "flex"; header.style.alignItems = "center"; header.style.height = "auto";
        header.style.minHeight = "34px"; header.style.paddingTop = "4px"; header.style.paddingBottom = "4px";
        header.style.whiteSpace = "nowrap"; // the title is a bare text node: it inherits this
        Object.assign(box.style, { whiteSpace: "normal", marginLeft: "auto", display: "flex", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center", rowGap: "4px", minWidth: "0", lineHeight: "22px" });
        header.append(box);
      }
      else {
        const anchor = listAnchor(list);
        if (anchor) anchor.insertAdjacentElement("beforebegin", el("div", { class: "totr-bar totr", "data-totr-ui": "1" }, el("strong", null, "Overseer"), box));
      }
    }
    /**
     * 0.8.22: where the Show chips and the status line go — just above Torn's list. Torn now
     * lays the rows out absolutely inside a virtualized list, so anything put among the rows
     * sat underneath row 1 (the faint text under the first item on Manage).
     */
    function listAnchor(list) {
      const parent = list[0] && list[0].row.parentElement;
      if (!parent) return null;
      return parent.closest("[data-testid='virtualized-list']") || parent.closest("table") || parent;
    }
    /** 0.8.14 (WO-93 C): hide rows that don't match the Show chip (FILL ALL then skips them too). */
    // 0.8.24: Torn now places each row at a fixed spot in a virtualized list (translate: 0px Ypx),
    // so hiding a row left a gap. Hide the row's whole slot and move the shown rows up; when the
    // filter is cleared, put each row back on Torn's own spot.
    function slotOf(r) { return r.row.closest("[data-testid='sortable-item']") || r.row; }
    function yOf(n) { const m = String(n.style.translate || "").match(/(-?\d+(?:\.\d+)?)px\s*$/); return m ? Number(m[1]) : 0; }
    function applyUseFilter(list) {
      for (const r of list) {
        const s = sell.get(r.itemId);
        const hide = useFilter === "ready" ? !readyToFill(r) : useFilter === "unpriced" ? !notPriced(r) : !matchesUse(s ? s.uses : null, useFilter);
        const slot = slotOf(r);
        if (slot !== r.row && r.row.dataset.totrUseHidden === "1") { delete r.row.dataset.totrUseHidden; r.row.style.display = ""; }
        if (hide && slot.dataset.totrUseHidden !== "1") { slot.dataset.totrUseHidden = "1"; slot.style.display = "none"; }
        else if (!hide && slot.dataset.totrUseHidden === "1") { delete slot.dataset.totrUseHidden; slot.style.display = ""; }
      }
      restack(list);
    }
    function restack(list) {
      const slots = list.map(slotOf).filter((n) => n.dataset && n.dataset.testid === "sortable-item");
      if (!slots.length) return;
      for (const n of slots) {
        // Torn's own spot: read it again unless the row still sits where we put it.
        if (!n.dataset.totrMoved || n.style.translate !== n.dataset.totrMoved) { n.dataset.totrY = String(yOf(n)); delete n.dataset.totrMoved; }
      }
      const ys = [...new Set(slots.map((n) => Number(n.dataset.totrY)))].sort((a, b) => a - b);
      const step = ys.length > 1 ? ys[1] - ys[0] : (slots[0].offsetHeight || 36);
      const shown = slots.filter((n) => n.dataset.totrUseHidden !== "1").sort((a, b) => Number(a.dataset.totrY) - Number(b.dataset.totrY));
      shown.forEach((n, i) => {
        if (useFilter == null) {
          if (n.dataset.totrMoved) { n.style.translate = `0px ${n.dataset.totrY}px`; delete n.dataset.totrMoved; }
          return;
        }
        const want = `0px ${i * step}px`;
        if (n.style.translate !== want) n.style.translate = want;
        n.dataset.totrMoved = n.style.translate;
      });
    }
    /**
     * 0.8.50 (plan step 14, the approved "Bazaar Add page — condensed rows and filters" mockup):
     * state chips beside the use colours. Ready to fill = has a fresh sell-list price that is not
     * already typed (and, on Add, something left to list after Keep 1). Not priced = no sell-list
     * price: priced by hand, switched off, or unknown.
     */
    function readyToFill(r) {
      const s = sell.get(r.itemId);
      if (!s || s.sellAt == null || !canFillFrom(s, Date.now())) return false;
      if (priceMatches(listedPrice(r.price), s.sellAt)) return false;
      return isManage() || listQty(r, false) > 0;
    }
    function notPriced(r) { const s = sell.get(r.itemId); return !!s && s.sellAt == null; }
    function useBar(list) {
      const counts = Object.fromEntries(ITEM_USES.map((u) => [u, 0]));
      const ready = list.filter(readyToFill).length;
      const unpriced = list.filter(notPriced).length;
      let any = false;
      for (const r of list) {
        const s = sell.get(r.itemId);
        for (const u of usesOf(s && s.uses)) { counts[u]++; any = true; }
      }
      let bar = document.getElementById("totr-usebar");
      if (!any && useFilter == null) { bar?.remove(); return; } // an older server: no tags, no chips
      const sig = `${useFilter}|${ready}|${unpriced}|${ITEM_USES.map((u) => counts[u]).join(",")}`;
      if (bar && bar.isConnected && bar.dataset.sig === sig) return;
      const pick = (u) => { useFilter = useFilter === u ? null : u; applyUseFilter(rows()); useBar(rows()); };
      const next = el("div", { id: "totr-usebar", class: "totr-usebar", "data-totr-ui": "1", "data-sig": sig },
        el("span", null, "Show"),
        el("button", { type: "button", "aria-pressed": String(useFilter == null), onclick: () => pick(null) }, "All"),
        // 0.9.2: no "Ready to fill" on Manage — rows there are fixed by the reprice rules, not filled.
        (ready || useFilter === "ready") && !isManage()
          ? el("button", { type: "button", "aria-pressed": String(useFilter === "ready"), title: "Rows with a sell-list price you haven't typed in yet", onclick: () => pick("ready") }, `Ready to fill ${ready}`)
          : null,
        unpriced || useFilter === "unpriced"
          ? el("button", { type: "button", "aria-pressed": String(useFilter === "unpriced"), title: "Rows with no sell-list price: priced by hand, not selling, or no rule", onclick: () => pick("unpriced") }, `Not priced ${unpriced}`)
          : null,
        ...ITEM_USES.filter((u) => counts[u] || useFilter === u).map((u) =>
          el("button", { type: "button", "aria-pressed": String(useFilter === u), title: USE_HINT[u], onclick: () => pick(u) }, el("span", { class: `totr-sq totr-sq--${u}` }), `${USE_LABEL[u]} ${counts[u]}`)));
      if (bar && bar.isConnected) { bar.replaceWith(next); return; }
      const anchor = listAnchor(list);
      if (anchor) anchor.insertAdjacentElement("beforebegin", next);
    }
    /** 0.8.25: an item's uses as small colour squares; the Show bar up top is the key. */
    function useSquares(uses) {
      return el("span", { class: "totr-sqs", title: uses.map((u) => USE_LABEL[u]).join(" · ") }, ...uses.map((u) => el("span", { class: `totr-sq totr-sq--${u}` })));
    }
    function statusLine(list) {
      let line = document.getElementById("totr-bzline");
      const loaded = list.filter((r) => sell.get(r.itemId));
      const byHand = loaded.filter((r) => sell.get(r.itemId).sellAt == null && sell.get(r.itemId).reason !== "priced_by_hand").length;
      const notSelling = loaded.filter((r) => sell.get(r.itemId).reason === "priced_by_hand").length;
      const oldest = loaded.reduce((m, r) => { const s = sell.get(r.itemId); return isCached(s) ? Math.min(m, s.cachedAt) : m; }, Infinity);
      const cachedNote = Number.isFinite(oldest) ? ` · showing prices from ${agoText(Date.now() - oldest)}, refreshing…` : "";
      const text = lastError ? `Overseer: ${lastError}${cachedNote}` : `Overseer prices from your sell list${byHand ? ` · ${byHand} priced by hand` : ""}${notSelling ? ` · ${notSelling} not selling` : ""}${stockNote ? ` · ${stockNote}` : ""} · v${VERSION}`;
      if (line && line.isConnected) { if (line.textContent !== text) line.textContent = text; return; }
      const anchor = listAnchor(list);
      if (!anchor) return;
      line = el("div", { id: "totr-bzline", class: "totr-bzline" + (lastError ? " totr-error" : ""), "data-totr-ui": "1" }, text);
      anchor.insertAdjacentElement("beforebegin", line);
    }

    async function load(list) {
      if (Date.now() < retryAfter) return false;
      // 0.8.18: rows showing CACHED prices are asked for again until a fresh answer lands.
      const ids = [...new Set(list.map((r) => r.itemId).filter((id) => id && (!sell.has(id) || isCached(sell.get(id))) && !pending.has(id)))].slice(0, 100);
      if (!ids.length) return false;
      ids.forEach((id) => pending.add(id));
      try {
        const res = await callTrader("sell_prices", { itemIds: ids });
        const now = Date.now();
        if (fresh.loadedAt == null) fresh.loadedAt = now; // the oldest batch is the one that matters
        const refsAt = Date.parse((res && res.referencesAt) || "");
        if (Number.isFinite(refsAt)) fresh.refsAt = fresh.refsAt == null ? refsAt : Math.min(fresh.refsAt, refsAt);
        if (isManage()) for (const r of rows()) if (r.itemId && !savedPrices.has(r.itemId)) savedPrices.set(r.itemId, listedPrice(r.price));
        for (const it of (res && res.items) || []) sell.set(it.itemId, it);
        for (const id of ids) if (!sell.has(id) || isCached(sell.get(id))) sell.set(id, null);
        gmSet(STORE.sellCache, sellCachePut(gmGet(STORE.sellCache, {}), (res && res.items) || [], now));
        lastError = null;
      } catch (err) {
        const permanent = (err && [401, 402, 403].includes(err.status)) || /Unknown action/i.test(String(err && err.message));
        lastError = err && err.status === 402 ? "the sell list needs an Overseer Trading subscription."
          : /Unknown action/i.test(String(err && err.message)) ? "the sell list isn't live yet."
          : `${(err && err.message) || String(err)} — retrying shortly.`;
        // 0.7.4: only a PERMANENT answer settles the rows as unpriced. A one-off 500 used to mark
        // every row on the page "Priced by hand" for the rest of the visit; now the rows stay
        // unloaded and the next pass asks again after a short pause.
        if (permanent) for (const id of ids) sell.set(id, null);
        else {
          // 0.8.18: show the last prices this page saw instead of nothing (labelled, and
          // Fill won't type them once they're over 10 minutes old).
          const cached = sellCacheGet(gmGet(STORE.sellCache, {}), ids.filter((id) => !sell.has(id)), Date.now());
          if (isManage()) for (const r of rows()) if (r.itemId && !savedPrices.has(r.itemId)) savedPrices.set(r.itemId, listedPrice(r.price));
          for (const [id, item] of cached) sell.set(id, item);
          retryAfter = Date.now() + SELL_RETRY_MS;
          // Torn's bazaar page can sit still, so don't wait for a DOM change to ask again.
          if (IS_BROWSER) setTimeout(() => { run().catch(() => {}); }, SELL_RETRY_MS + 50);
        }
      }
      ids.forEach((id) => pending.delete(id));
      return true;
    }

    // ---- stock check (WO-40) ---------------------------------------------------------------
    // The ledger can't see stock that left without a log entry (museum exchanges, item use from
    // a year ago), so it thinks you still hold it. Once the page has stopped changing for a few
    // seconds, send what this page shows — Add = your inventory, Manage = your listings — at
    // most once per 10 minutes per page. The server compares the two with your open lots once a
    // day; nothing here changes anything on Torn.
    const STOCK_EVERY_MS = 10 * 60 * 1000;
    const STOCK_SETTLE_MS = 3000;
    const STOCK_MAX_ITEMS = 2000;
    let stockNote = null;
    let stockOff = false; // the server doesn't know stock_snapshot yet — stop asking this visit

    // 0.8.7: armed ONCE, never pushed back. run() fires on every DOM change, and Torn's
    // sidebar redraws its energy/nerve/happy countdowns every second — clearing and restarting
    // the timer on each run meant the 3 s settle never elapsed and the Add page was never sent
    // (Fulgrim, 2026-11-07: Manage got through in a quiet moment, Add never did).
    const stockSettle = settleOnce(STOCK_SETTLE_MS);
    function scheduleStock() {
      if (stockOff) return;
      stockSettle(() => { sendStock().catch(() => { /* noted below */ }); });
    }
    async function sendStock() {
      const page = isManage() ? "manage" : "add";
      const sentAt = gmGet(STORE.stockSentAt, {}) || {};
      if (!snapshotDue(sentAt, page, Date.now(), STOCK_EVERY_MS)) return;
      const list = rows();
      if (!list.length) return;
      const snap = stockSnapshotItems(list.map((r) => ({ itemId: r.itemId, count: r.count })));
      if (!snap.items.length) return;
      const items = snap.items.slice(0, STOCK_MAX_ITEMS);
      const complete = snap.complete && items.length === snap.items.length;
      try {
        await callTrader("stock_snapshot", { page, items, complete });
        gmSet(STORE.stockSentAt, { ...sentAt, [page]: Date.now() });
        stockNote = `stock check sent (${items.length} item${items.length === 1 ? "" : "s"}${complete ? "" : ", partial"})`;
      } catch (err) {
        if (/Unknown action/i.test(String(err && err.message))) { stockOff = true; stockNote = null; }
        else stockNote = "stock check not sent";
      }
      statusLine(rows());
    }

    async function run() {
      const list = rows();
      if (!list.length) return;
      if (!hasKey()) {
        lastError = "connect first: pick \"Set Torn API key\" in the Tampermonkey menu and paste your Torn key.";
        statusLine(list);
        return;
      }
      if (await load(list)) document.getElementById("totr-bzline")?.remove();
      if (isManage()) {
        // 0.9.0: rules once per page, listings for the rows on the page (both refresh the rows).
        loadRules().then(() => { for (const r of rows()) refresh(r); headerLinks(rows()); }).catch(() => {});
        loadListings(list.map((r) => r.itemId).filter(Boolean)).catch(() => {});
      }
      list.forEach(decorate);
      applyUseFilter(list);
      useBar(list);
      headerLinks(list);
      updateWorth(list);
      updateAge();
      statusLine(list);
      if (!lastError) scheduleStock();
    }

    // ---- 0.9.0: SETTINGS → the reprice rules box ----------------------------------------
    let rulesBox = null;
    function closeRulesBox() { if (rulesBox) { rulesBox.remove(); rulesBox = null; } }
    function openRulesBox(anchor) {
      if (rulesBox) { closeRulesBox(); return; }
      const num = (value, label, width) => el("input", { type: "number", class: "totr-rules-num", value: String(value), "aria-label": label, min: "0", style: `width:${width || 52}px` });
      const f = {
        overPct: num(rules.overPct, "Too expensive: percent over"),
        minQty: num(rules.minQty, "Minimum items in that bazaar"),
        underPct: num(rules.underPct, "Too cheap: percent under"),
        minGap: num(rules.minGap, "Ignore gaps under dollars", 72),
        waitCheck: el("input", { type: "checkbox", checked: rules.waitCheck ? "" : null }),
      };
      f.waitCheck.checked = !!rules.waitCheck;
      const msg = el("span", { class: "totr-muted", role: "status" });
      const fill = (r) => { f.overPct.value = r.overPct; f.minQty.value = r.minQty; f.underPct.value = r.underPct; f.minGap.value = r.minGap; f.waitCheck.checked = !!r.waitCheck; };
      const save = async (btn) => {
        const next = { overPct: Number(f.overPct.value), minQty: Number(f.minQty.value), underPct: Number(f.underPct.value), minGap: Number(f.minGap.value), waitCheck: f.waitCheck.checked };
        btn.disabled = true; msg.textContent = "Saving…";
        try {
          const res = await callTrader("reprice_rules", { rules: next });
          rules = repriceRulesOf(res && res.rules ? res.rules : next);
          gmSet(STORE.repriceRules, rules);
          msg.textContent = "Saved.";
          for (const r of rows()) refresh(r);
          headerLinks(rows());
        } catch (err) {
          msg.textContent = `Not saved: ${(err && err.message) || err}`;
        } finally { btn.disabled = false; }
      };
      const saveBtn = el("button", { type: "button", class: "totr-mini totr-rules-save", onclick: (e) => save(e.currentTarget) }, "Save");
      rulesBox = el("div", { class: "totr totr-pick-pop totr-rules", "data-totr-ui": "1", role: "dialog", "aria-label": "Reprice rules" },
        el("div", { class: "totr-pick-head" }, el("strong", null, "Reprice rules"),
          el("button", { type: "button", class: "totr-pick-x", "aria-label": "Close", onclick: closeRulesBox }, "✕")),
        el("div", { class: "totr-rules-body" },
          el("p", { class: "totr-muted" }, "FIX only flags a price when one of these is true."),
          el("div", { class: "totr-rules-card" }, el("strong", { class: "totr-rules-over" }, "Too expensive"),
            el("div", { class: "totr-rules-line" }, "More than ", f.overPct, "% over the cheapest bazaar that has at least ", f.minQty, " of the item")),
          el("div", { class: "totr-rules-card" }, el("strong", { class: "totr-rules-under" }, "Too cheap"),
            el("div", { class: "totr-rules-line" }, "More than ", f.underPct, "% under the cheapest other bazaar, any quantity")),
          el("div", { class: "totr-rules-line" }, "Ignore gaps under $", f.minGap),
          el("label", { class: "totr-rules-line" }, f.waitCheck, " Wait one bazaar check before flagging"),
          el("p", { class: "totr-muted" }, "Below your floor (what you paid + your %): always flagged.")),
        el("div", { class: "totr-pick-foot totr-rules-foot" },
          el("a", { class: "totr-linkbtn", href: `${SITE_URL}/trading/bazaar`, target: "_blank", rel: "noopener" }, "Visit tornoverseer.com ↗"),
          el("button", { type: "button", class: "totr-linkbtn", title: `Back to ${REPRICE_DEFAULTS.overPct}% / ${REPRICE_DEFAULTS.minQty} items / ${REPRICE_DEFAULTS.underPct}% / $${REPRICE_DEFAULTS.minGap} / wait on — press Save to keep them`, onclick: () => { fill(REPRICE_DEFAULTS); msg.textContent = "Defaults filled in — press Save to keep them."; } }, "Restore Default Settings"),
          saveBtn),
        el("div", { class: "totr-rules-msg" }, msg));
      document.body.append(rulesBox);
      const rect = anchor.getBoundingClientRect();
      rulesBox.style.top = `${Math.round(window.scrollY + rect.bottom + 6)}px`;
      rulesBox.style.left = `${Math.round(Math.max(8, Math.min(window.scrollX + rect.right - 420, window.scrollX + document.documentElement.clientWidth - 430)))}px`;
      if (!rulesLoaded) loadRules().then(() => { if (rulesBox) fill(rules); }).catch(() => {});
    }

    if (IS_BROWSER) document.addEventListener("click", (e) => {
      if (popup && !popup.contains(e.target) && !(e.target.closest && e.target.closest(".totr-dollar"))) closePopup();
      if (rulesBox && !rulesBox.contains(e.target) && !(e.target.closest && e.target.closest("#totr-hlinks"))) closeRulesBox();
    });
    return { onRoute: run };
  })();

  // --- Someone's bazaar + item market (TS-5) — skeletons ---------------------------------
  // --- Item market: bazaar strip (TS-5) --------------------------------------------------
  // VERIFY: item id from the market hash (#/market/view=search&itemID=206…) or the expanded
  // item's aria-controls; strip goes above Torn's seller list.
  // ---- 0.7.12: "How do you mostly sell?" — shared by the buy pages ---------------------
  let modeChooserOpen = false;
  /** The chooser bar (not chosen yet, or "change" pressed). Picking reloads so every mark redraws. */
  function sellModeBar() {
    const mode = prefs().sellMode;
    // 0.7.14: also saved to your Overseer account (WO-64), so every device and the site's
    // Trading → Items page agree. The reload waits for the save (or its failure) briefly.
    const pick = (m) => {
      gmSet(STORE.sellMode, m);
      modeChooserOpen = false;
      const done = () => location.reload();
      callTrader("sell_mode", { mode: m }).then(done, done);
      setTimeout(done, 2500);
    };
    return el("div", { class: "totr-bar", id: "totr-mode-bar", "data-totr-ui": "1" },
      el("strong", null, "Overseer"),
      el("span", null, "How do you mostly sell?"),
      el("span", { class: "totr-mode" }, ...SELL_MODES.map((m) =>
        el("button", { type: "button", class: "totr-mode-btn" + (mode === m ? " totr-mode-btn--on" : ""), onclick: () => pick(m) }, SELL_MODE_LABELS[m]))),
      el("span", { class: "totr-muted" }, "Highlights then show only what fits how you make money. Change it any time."));
  }
  /** 0.7.14: no choice on this device yet? Take the one saved to the account (once per page load). */
  let modePulled = false;
  function pullSellMode() {
    if (modePulled || prefs().sellMode || (!hasKey())) return;
    modePulled = true;
    callTrader("sell_mode").then((res) => {
      const m = sellModeOf(res && res.mode);
      if (m && !prefs().sellMode) { gmSet(STORE.sellMode, m); location.reload(); }
    }).catch(() => { /* older server or offline: the chooser still asks */ });
  }
  /**
   * 0.8.46 (plan step 16, F7): the deal line lives on the site (Watchlist → Deal line), one
   * per account. Pulled once per page load into local storage; the local value is only the
   * fallback for when Overseer can't be reached (or nobody saved one: 90%).
   */
  let dealPulled = false;
  function pullDealLine() {
    if (dealPulled || !hasKey()) return;
    dealPulled = true;
    callTrader("deal_line").then((res) => {
      const pct = Number(res && res.pct);
      if (Number.isInteger(pct) && pct >= 1 && pct <= 100 && pct !== prefs().dealPct) gmSet(STORE.dealPct, pct);
    }).catch(() => { /* older server or offline: keep the local deal line */ });
  }
  /** The site's Item page for one item (WO-64). */
  function itemPageUrl(itemId, tab) {
    return `${SITE_URL}/trading/items/${itemId}${tab ? `?tab=${tab}` : ""}`;
  }

  /** "Selling via Bazaar · change" for a panel header once a mode is picked. */
  function sellModeLink() {
    const mode = prefs().sellMode;
    if (!mode) return null;
    return el("button", { type: "button", class: "totr-linkbtn", title: "Change how you mostly sell", onclick: () => { modeChooserOpen = true; document.getElementById("totr-mode-bar")?.remove(); window.dispatchEvent(new HashChangeEvent("hashchange")); } }, `Selling via ${SELL_MODE_LABELS[mode]} · change`);
  }
  /** Put the chooser before `anchor` when it is wanted and not already there. */
  function placeSellModeBar(anchor) {
    pullSellMode();
    pullDealLine();
    const want = !prefs().sellMode || modeChooserOpen;
    const bar = document.getElementById("totr-mode-bar");
    if (!want) { bar?.remove(); return; }
    if (bar && bar.isConnected) return;
    if (anchor && anchor.parentElement) anchor.insertAdjacentElement("beforebegin", sellModeBar());
  }
  // Bazaar mode's resale price: your sell-list price, from `sell_prices` (100 ids a call).
  // 0.7.15: keeps the MC-3 `market` snapshot too, so the resale chip can check the cheapest listing.
  const sellAtCache = new Map(); // itemId → { sellAt, market, resaleCap } | null
  const sellAtOf = (id) => { const v = sellAtCache.get(id); return v ? v.sellAt : null; };
  const sellMarketOf = (id) => { const v = sellAtCache.get(id); return v ? v.market : null; };
  // 0.9.6 (WO-138): the most a resale chip may count for the item (null from an older server).
  const resaleCapOf = (id) => { const v = sellAtCache.get(id); return v ? v.resaleCap : null; };
  async function loadSellAt(ids) {
    const want = [...new Set(ids)].filter((id) => !sellAtCache.has(id));
    for (let i = 0; i < want.length; i += 100) {
      const chunk = want.slice(i, i + 100);
      try {
        const res = await callTrader("sell_prices", { itemIds: chunk });
        for (const it of (res && res.items) || []) sellAtCache.set(it.itemId, it.sellAt != null ? { sellAt: Number(it.sellAt), market: it.market || null, resaleCap: Number(it.resaleCap) > 0 ? Number(it.resaleCap) : null } : null);
      } catch { return false; } // leave uncached; the next scan retries
      for (const id of chunk) if (!sellAtCache.has(id)) sellAtCache.set(id, null);
    }
    return true;
  }

  modules.itemMarket = (() => {
    let current = { itemId: null, data: null, error: null, slow: false };
    // 0.8.14 (WO-93 B): "+N more" stays open for this page visit, across items.
    let showAll = false;
    // 0.8.15: which quote is in flight (a newer load or a Retry outdates the older answer).
    let loadSeq = 0;
    let loading = false;

    function itemIdNow() {
      const m = location.hash.match(/itemID=(\d+)/i);
      if (m) return Number(m[1]);
      const btn = document.querySelector("button[aria-controls^='wai-itemInfo-'][aria-expanded='true']");
      const id = btn && btn.getAttribute("aria-controls").split("-").pop();
      return id && /^\d+$/.test(id) ? Number(id) : null;
    }

    // 0.8.15: Torn can keep more than one seller list in the page (a hidden or outgoing copy
    // next to the one on screen) — take the first one that is actually drawn.
    function anchor() {
      const all = [...document.querySelectorAll("[class*='sellerListWrapper___'], [class^='sellerList___'], [class*=' sellerList___']")];
      const drawn = (n) => n.getClientRects().length > 0 || [...n.children].some((c) => c.getClientRects().length > 0);
      return all.find(drawn) || all[0] || null;
    }
    /** The one strip that sits in `a`; any other copy (a stale list, a node Torn cloned) is removed. */
    function stripIn(a) {
      let strip = null;
      for (const s of document.querySelectorAll("#totr-strip")) {
        if (!strip && a.contains(s)) strip = s; else s.remove();
      }
      return strip;
    }

    // 0.8.15: a drawing error must never leave the loading cards up for good — say what broke.
    function render() {
      try { draw(); } catch (err) {
        console.warn("[Overseer Trading] strip", err);
        const strip = document.getElementById("totr-strip");
        if (!strip) return;
        strip.style.minHeight = "";
        strip.replaceChildren(
          el("div", { class: "totr-head" }, el("strong", null, "Bazaars")),
          el("div", { class: "totr-body" }, el("div", { class: "totr-error" }, `Couldn't show this box (${(err && err.message) || err}). Please report it in the Overseer Discord — script v${VERSION}.`)));
      }
    }

    function draw() {
      const a = anchor();
      if (!a) return;
      let strip = stripIn(a);
      // Inside Torn's seller list at the top: as its sibling it became a narrow flex column.
      if (!strip) { strip = el("div", { id: "totr-strip", class: "totr", style: "width:100%;flex-basis:100%;box-sizing:border-box;margin-bottom:8px" }); a.prepend(strip); }
      const d = current.data;
      const { sellMode: mode, dealPct: stripDealPct } = prefs();
      placeSellModeBar(strip);
      const head = el("div", { class: "totr-head" }, el("strong", null, "Bazaars"));
      // 0.8.14 (WO-93 A): the strip keeps its height while it loads — Full page / Price check are
      // there from the start, the body holds skeleton cards, and the last real height is the
      // minimum — so Torn's Buy buttons below don't jump under the cursor when the quote lands.
      const reserved = stripMinHeight(gmGet(STORE.stripHeight, null));
      strip.style.minHeight = !d && !current.error && reserved ? `${reserved}px` : "";
      const total = d && Array.isArray(d.bazaars) ? d.bazaars.length : 0;
      const cards = stripCards(d && d.bazaars ? [...d.bazaars].sort((x, y) => x.price - y.price) : [], showAll);
      if (!d) {
        head.append(
          el("span", { class: "totr-muted" }, current.error ? "" : current.slow ? "Overseer is taking longer than usual…" : "Market … · checking bazaars"),
          !current.error && current.slow && current.itemId ? el("button", { class: "totr-mini", type: "button", title: "Ask again", onclick: () => load(current.itemId) }, "Retry") : null,
          current.itemId ? el("a", { class: "totr-mini", href: itemPageUrl(current.itemId), target: "_blank", rel: "noopener", style: "margin-left:auto;display:inline-flex;align-items:center;text-decoration:none", title: "Every listing, buyers and your three ways to sell, on Overseer" }, "Full page") : null,
          current.itemId ? el("button", { class: "totr-mini", type: "button", onclick: () => modules.priceCheck.toggle(current.itemId, strip, {}) }, "Price check") : null,
        );
      }
      if (d) {
        head.append(...[
          el("span", { class: "totr-muted" }, `Market ${fmtMoney(d.marketValue)}`),
          netAfterFee(d.marketValue) != null ? el("span", { class: "totr-muted", title: "What a sale at market value pays you after Torn's 5% item market fee — pay more than this and reselling at MV loses money." }, `· ${fmtMoney(netAfterFee(d.marketValue))} after 5% fee`) : null,
          d.buyPrice != null ? el("span", { class: "totr-muted" }, `You buy at ${fmtMoney(d.buyPrice)}`) : null,
          mode === "bazaar" && sellAtOf(current.itemId) != null ? el("span", { class: "totr-muted" }, `· You sell at ${fmtMoney(sellAtOf(current.itemId))}`) : null,
          // 0.8.14 (WO-93 C): what the item is for, from Torn's own item text.
          ...usesOf(d.uses).map((u) => el("span", { class: `totr-use totr-use--${u}`, title: USE_HINT[u] }, USE_LABEL[u])),
          total ? el("span", { class: "totr-muted", title: "The cheapest bazaars selling this item right now — every one, deal or not. Deals (the Overseer eye) are a separate list: items on your Script Pricelist at or under your price." }, stripCountLabel(cards.shown.length, total)) : null,
          sellModeLink(),
          el("a", { class: "totr-mini", href: itemPageUrl(current.itemId), target: "_blank", rel: "noopener", style: "margin-left:auto;display:inline-flex;align-items:center;text-decoration:none", title: "Every listing, buyers and your three ways to sell, on Overseer" }, "Full page"),
          el("button", { class: "totr-mini", type: "button", onclick: () => modules.priceCheck.toggle(current.itemId, strip, { name: d.itemName }) }, "Price check"),
        ].filter(Boolean)); // native append() would print a null as the text "null" // native append() would print a null as the text "null"
      }
      // 0.8.10: players read this strip as a deals list and asked why a −17% item never reached
      // their Deals. Deals only watch your Script Pricelist — say so, and offer the one-tap add
      // (the site starts the row at your deal % of MV; you still press Save there).
      let notOnList = null;
      if (d && d.buyPrice == null && d.marketValue > 0) {
        const pct = prefs().dealPct;
        notOnList = el("div", { class: "totr-muted", style: "width:100%;flex-basis:100%;display:flex;gap:8px;align-items:center;flex-wrap:wrap" },
          el("span", null, "Not on your Script Pricelist — Deals only alert for items on it."),
          el("a", { class: "totr-mini", href: `${SITE_URL}/trading/buy-list?add=${current.itemId}&pct=${pct}`, target: "_blank", rel: "noopener", style: "display:inline-flex;align-items:center;text-decoration:none", title: `Opens Overseer with ${d.itemName || "this item"} started at ${pct}% of market value (${fmtMoney(Math.round(d.marketValue * pct / 100))}); press Save there.` },
            `Add at ${fmtMoney(Math.round(d.marketValue * pct / 100))}`));
      }
      const body = el("div", { class: "totr-body", style: "flex-direction:row;flex-wrap:wrap" });
      if (current.error) body.append(el("div", { class: "totr-error" }, current.error));
      else if (!d) {
        for (let i = 0; i < STRIP_SHOW; i++) {
          body.append(el("div", { class: "totr-card totr-card--skel", "aria-hidden": "true" },
            el("span", { class: "totr-skel-bar", style: "width:96px" }), el("span", { class: "totr-skel-bar", style: "width:60px" })));
        }
      }
      else if (!d.bazaars || !d.bazaars.length) body.append(el("div", { class: "totr-muted" }, d.bazaarError ? "Bazaar listings unavailable right now." : "No bazaars selling this right now."));
      else {
        for (const b of cards.shown) {
          const pct = d.marketValue ? ((b.price - d.marketValue) / d.marketValue) * 100 : null;
          const under = d.buyPrice != null && b.price < d.buyPrice;
          const href = b.playerId ? `https://www.torn.com/bazaar.php?userId=${b.playerId}&totr=${current.itemId}-${b.price}#/` : null;
          // Two lines: "Name  $300 × 1" / tag.
          body.append(el(href ? "a" : "div", { href, target: href ? "_blank" : null, rel: href ? "noopener" : null, class: "totr-card" + (under ? " totr-card--under" : "") },
            el("span", { class: "totr-card-line" },
              el("span", { class: "totr-card-name" }, b.name || "Bazaar"),
              el("strong", null, fmtMoney(b.price)),
              el("span", { class: "totr-muted" }, `× ${b.qty}`)),
            stripChip(b, under, pct, mode, d, stripDealPct)));
        }
        if (cards.hidden) body.append(el("button", { class: "totr-mini totr-mini--more", type: "button", onclick: () => { showAll = true; render(); } }, `+${cards.hidden} more`));
        else if (showAll && total > STRIP_SHOW) body.append(el("button", { class: "totr-mini totr-mini--more", type: "button", onclick: () => { showAll = false; render(); } }, "Show fewer"));
        if (d.hiddenOutliers) body.append(el("div", { class: "totr-muted", style: "flex-basis:100%" }, `${d.hiddenOutliers} dollar-bazaar listing${d.hiddenOutliers === 1 ? "" : "s"} hidden`));
      }
      // The pricelist line goes under the cards now, inside the height reserved above.
      if (notOnList) body.append(notOnList);
      strip.replaceChildren(head, body);
      // Remember a settled, folded strip's height for the next item's loading state.
      if (d && !showAll && strip.offsetHeight) gmSet(STORE.stripHeight, strip.offsetHeight);
    }

    /** One chip per strip card: blue under your buy, else what fits the sell mode. */
    function stripChip(b, under, pct, mode, d, dealPct) {
      if (under) return el("span", { class: "totr-chip totr-chip--buy" }, "Under your buy");
      if (showsMarketPct(mode)) {
        // 0.8.10: green only at or under your deal % of MV (−10% or better at the default 90) —
        // a −0.6% listing used to glow the same green as −17%, and read as a deal.
        if (pct == null) return null;
        const { cls, title } = stripPctLook(pct, dealPct, d && d.stock, Date.now(), d && d.mvSource);
        return el("span", { class: "totr-chip " + cls, title }, pctMvLabel(pct));
      }
      // 0.8.31: judged against the live floor on this page — the other bazaars in this strip and
      // the item market's cheapest listing — not only the (up to 3 h old) bazaar snapshot.
      const others = (d.bazaars || []).filter((x) => x !== b && Number(x.price) > 1).map((x) => Number(x.price));
      const v = resaleVerdict({ mode, ask: b.price, marketValue: d.marketValue, sellAt: sellAtOf(current.itemId), resaleCap: resaleCapOf(current.itemId), market: sellMarketOf(current.itemId), stock: d.stock, quote: d,
        bazaarLow: others.length ? Math.min(...others) : null, itemMarketLow: itemMarketLowOnPage() }, Date.now());
      return v ? el("span", { class: "totr-chip totr-chip--ok", title: v.title }, v.label) : null;
    }

    /** The item market's cheapest listing for the open item, read off this page: its grid tile
     *  (Torn shows the item-market low there), else the cheapest seller row. Null if neither. */
    function itemMarketLowOnPage() {
      try {
        const tile = gridTiles().find((t) => t.itemId === current.itemId);
        if (tile && tile.price > 1) return tile.price;
        const a = anchor();
        const prices = a ? sellerRows(a).map((r) => r.price).filter((p) => p > 1) : [];
        return prices.length ? Math.min(...prices) : null;
      } catch { return null; }
    }

    async function load(itemId) {
      const seq = ++loadSeq;
      current = { itemId, data: null, error: null, slow: false };
      loading = true;
      if (prefs().sellMode === "bazaar") loadSellAt([itemId]).then(() => { if (current.itemId === itemId) render(); });
      render();
      // 0.8.15: after a few seconds the loading cards say so and offer Retry.
      const slowTimer = setTimeout(() => { if (seq === loadSeq && loading) { current.slow = true; render(); } }, STRIP_SLOW_MS);
      try {
        const res = await callTrader("quote", { itemIds: [itemId], bazaarLimit: STRIP_ASK });
        if (seq !== loadSeq) return;
        current.data = (res && res.items || []).find((q) => q.itemId === itemId) || null;
        if (!current.data) current.error = "No price data for this item.";
      } catch (err) {
        if (seq !== loadSeq) return;
        current.error = err.status === 402 ? "Trading needs an Overseer subscription." : (err.message || String(err));
      } finally {
        clearTimeout(slowTimer);
        if (seq === loadSeq) loading = false;
      }
      render();
    }

    // ---- category grid: outline tiles whose cheapest listing is at/under your buy price ------
    // Tiles are Torn's <li> with a "View info" button (aria-controls="wai-itemInfo-<id>") and a
    // "Buy item X, $1009, 280807 in total." button — both aria, so no hashed class names.
    const gridQuotes = new Map();   // itemId → quote (light) | null
    const gridPending = new Set();
    function gridTiles() {
      const out = [];
      for (const btn of document.querySelectorAll("button[aria-controls^='wai-itemInfo-']")) {
        const li = btn.closest("li");
        if (!li || li.closest(".totr, [data-totr-ui]")) continue;
        const id = Number(btn.getAttribute("aria-controls").replace(/\D/g, ""));
        const buy = li.querySelector("button[aria-label^='Buy item']");
        const m = buy && buy.getAttribute("aria-label").match(/\$([0-9][0-9,]*)/);
        const price = m ? Number(m[1].replace(/,/g, "")) : (moneyIn(li) || {}).value;
        if (id && price > 0) out.push({ li, itemId: id, price });
      }
      return out;
    }
    async function loadGrid(list) {
      const wanted = [...new Set(list.map((t) => t.itemId))].filter((id) => !gridQuotes.has(id) && !gridPending.has(id)).slice(0, 100);
      if (!wanted.length) return false;
      // 0.8.40: answers under 5 minutes old (from any page or tab) are used as they are.
      const known = cachedQuotes(wanted);
      for (const [id, q] of known) gridQuotes.set(id, q);
      const ids = wanted.filter((id) => !known.has(id));
      if (!ids.length) return true;
      ids.forEach((id) => gridPending.add(id));
      try {
        const res = await callTrader("quote", { itemIds: ids, bazaars: false });
        const items = (res && res.items) || [];
        for (const q of items) gridQuotes.set(q.itemId, q);
        rememberQuotes(items);
      } catch { /* leave unmarked; retried on the next scan */ ids.forEach((id) => gridPending.delete(id)); return known.size > 0; }
      for (const id of ids) { if (!gridQuotes.has(id)) gridQuotes.set(id, null); gridPending.delete(id); }
      return true;
    }
    function markGrid(list) {
      const mode = prefs().sellMode; // 0.8.37: once per pass, not once per tile
      for (const t of list) {
        const q = gridQuotes.get(t.itemId);
        const buyAt = q && q.buyPrice != null ? q.buyPrice : null;
        const deal = buyAt != null && t.price <= buyAt;
        // Buy-list deals win; otherwise a flip if reselling at MV clears the 5% fee. t.price is
        // read off the tile on every scan, so a listing that sold never leaves a stale chip.
        // 0.8.28: only deals are marked — a high sell-list target or stuck stock gets no outline.
        // 0.8.8 (WO-89): the tile price IS the item-market low, so no item-market resale here; the
        // bazaar low and "below your cost" still apply.
        const v = deal ? null : resaleVerdict({ mode, ask: t.price, marketValue: q && q.marketValue, sellAt: sellAtOf(t.itemId), resaleCap: resaleCapOf(t.itemId), market: sellMarketOf(t.itemId), stock: q && q.stock, quote: q }, Date.now());
        const sig = deal ? `d${t.price}:${buyAt}` : v ? `v${t.price}:${v.kind}:${v.label}` : "";
        if ((t.li.dataset.totrDeal || "") === sig) continue;
        t.li.dataset.totrDeal = sig;
        t.li.classList.toggle("totr-deal", deal);
        t.li.classList.toggle("totr-flip", verdictIsGreen(v));
        t.li.querySelector(".totr-dealchip")?.remove();
        const stuckNote = notSellingLine(q && q.stock, Date.now());
        const stuckTail = stuckNote ? `\n${stuckNote}` : "";
        if (deal) {
          const under = buyAt - t.price;
          t.li.append(el("span", { class: "totr-dealchip", "data-totr-ui": "1", title: `Cheapest listing ${fmtMoney(t.price)} · your Pricelist buy price ${fmtMoney(buyAt)}${stuckTail}` },
            under > 0 ? `${fmtMoney(under)} under your buy` : "at your buy"));
        } else if (v) {
          const why = v.kind === "resale" && v.resale.via === "market"
            ? `Cheapest listing ${fmtMoney(t.price)} · market value ${fmtMoney(q.marketValue)} · resold at MV it nets ${fmtMoney(netAfterFee(q.marketValue))} after Torn's 5% fee. MV is an average, not a promised sale.`
            : `Cheapest listing ${fmtMoney(t.price)} · ${v.title}`;
          t.li.append(el("span", { class: "totr-dealchip totr-dealchip--flip", "data-totr-ui": "1", title: why }, v.label));
        }
      }
    }
    async function grid() {
      const list = gridTiles();
      if (!list.length) return;
      placeSellModeBar(list[0].li.closest("ul") || list[0].li);
      markGrid(list);
      let changed = await loadGrid(list);
      if (prefs().sellMode === "bazaar") {
        const ids = list.map((t) => t.itemId).filter((id) => !sellAtCache.has(id)).slice(0, 100);
        if (ids.length && await loadSellAt(ids)) changed = true;
      }
      if (changed) markGrid(gridTiles());
    }

    // ---- 0.8.0 (WO-66): one dashed "your price" line in Torn's seller list ------------------
    // Torn already sorts the item's listings cheapest first, so per-row colours added little:
    // a single line shows where your buy price falls. VERIFY the row selector on live Torn.
    function sellerRows(a) {
      const rows = [];
      for (const row of a.querySelectorAll("[class*='rowWrapper___'], li[class*='row___'], [class*='sellerRow___']")) {
        if (row.closest(".totr, [data-totr-ui]") || row.parentElement?.closest("[class*='rowWrapper___'], [class*='sellerRow___']")) continue;
        const m = moneyIn(row);
        if (m) rows.push({ row, price: m.value });
      }
      return rows;
    }
    // 0.8.6 (WO-83): the same fill on the item market — a seller row's quantity box, when it
    // opens empty, gets as many as you can afford of what that seller has. VERIFY the row and
    // quantity selectors on live Torn (the box appears after the row's Buy is clicked).
    function prefillSellerRows(a) {
      for (const { row, price } of sellerRows(a)) {
        const input = [...row.querySelectorAll("input")].find((x) => !x.closest("[data-totr-ui]") && x.type !== "hidden" && x.type !== "checkbox");
        if (!input || input.dataset.totrPrefilled) continue;
        input.dataset.totrPrefilled = "1";
        const pre = prefillQty(price, parseStock(row.textContent), walletNow(), input.value);
        if (!pre) continue;
        if (pre.qty > 0) setNativeValue(input, pre.qty);
        (input.parentElement || row).appendChild(el("span", { class: "totr-maxline", "data-totr-ui": "1" }, pre.line));
      }
    }
    function markSellerList() {
      const a = anchor();
      if (!a) return;
      try { prefillSellerRows(a); } catch (err) { console.warn("[Overseer Trading] prefill", err); }
      const buy = current.data && current.data.buyPrice != null ? current.data.buyPrice : null;
      const old = a.querySelector(".totr-priceline");
      const rows = buy == null ? [] : sellerRows(a);
      const at = buy == null || !rows.length ? -1 : priceLineIndex(rows.map((r) => r.price), buy);
      if (at < 0) { old?.remove(); return; }
      const label = `YOUR PRICE ${fmtMoney(buy)} · ${at} under`;
      const before = rows[at] ? rows[at].row : null;
      if (old && old.textContent === label && old.nextElementSibling === before) return;
      old?.remove();
      const tag = before && before.tagName === "LI" ? "li" : "div";
      const line = el(tag, { class: "totr-priceline", "data-totr-ui": "1", role: "separator" }, label);
      if (before) before.before(line);
      else rows[rows.length - 1].row.after(line);
    }

    return {
      onRoute() {
        if (!hasKey()) return; // trade panel handles first sign-in
        grid();
        const id = itemIdNow();
        if (!id) return;
        if (id !== current.itemId) { load(id); return; }
        // 0.8.15: nothing loaded, nothing failed and nothing in flight = a stuck strip; ask again.
        if (!current.data && !current.error && !loading) { load(id); return; }
        // Redraw when the strip is missing, duplicated, or left behind in a list Torn replaced.
        const a = anchor();
        const strips = document.querySelectorAll("#totr-strip");
        if (strips.length !== 1 || (a && !a.contains(strips[0]))) render(); else placeSellModeBar(strips[0]);
        markSellerList();
      },
    };
  })();

  // --- Someone's bazaar: arrival + deals (TS-5) -------------------------------------------
  // Arrival: a strip card links here with ?totr=<itemId>-<price>; outline that item, scroll to
  // it, and say whether the price moved. Deals: listings under your buy price get a green
  // badge, at/under your deal % of market value an amber one. VERIFY data-testid selectors.
  modules.bazaarOther = (() => {
    let arrival = null;
    let dealsFor = null;
    let quotes = new Map();
    const pending = new Set();

    function cards() {
      return [...document.querySelectorAll("[data-testid='item']")].map((card) => {
        const img = card.querySelector("img[src*='/items/']");
        const m = img && img.getAttribute("src").match(/\/items\/(\d+)\//);
        const priceEl = card.querySelector("[data-testid='price']");
        const hit = moneyIn(priceEl);
        return { card, itemId: m ? Number(m[1]) : null, price: hit ? hit.value : null };
      }).filter((c) => c.itemId);
    }

    function readArrival() {
      if (arrival !== null) return arrival;
      const p = new URLSearchParams(location.search).get("totr");
      const m = p && p.match(/^(\d+)-(\d+)$/);
      arrival = m ? { itemId: Number(m[1]), price: Number(m[2]), done: false } : false;
      return arrival;
    }

    function showArrival(list) {
      const a = readArrival();
      if (!a || a.done) return;
      const hit = list.find((c) => c.itemId === a.itemId);
      if (!hit) return;
      a.done = true;
      hit.card.style.outline = "3px solid #8ab8ff";
      hit.card.style.outlineOffset = "2px";
      hit.card.scrollIntoView({ block: "center", behavior: "smooth" });
      const moved = hit.price != null && hit.price !== a.price
        ? (hit.price > a.price ? `Careful — price went up from ${fmtMoney(a.price)} to ${fmtMoney(hit.price)}.` : `Price dropped from ${fmtMoney(a.price)} to ${fmtMoney(hit.price)}.`)
        : `Here it is at ${fmtMoney(hit.price)}.`;
      const note = el("div", { class: "totr-bar", "data-totr-ui": "1" }, el("strong", null, "Overseer"), el("span", null, moved));
      hit.card.closest("[data-testid='bazaar-items']")?.before(note);
      try { const u = new URL(location.href); u.searchParams.delete("totr"); history.replaceState(history.state, "", u.toString()); } catch { /* ignore */ }
    }

    // 0.8.8 (WO-89): live item-market lows for the few listings that are cheap against MV but
    // not yet a verdict — the Funeral Wreath case (bazaar low $200, item market $369). Your key,
    // at most IM_CHECKS_PER_PAGE Torn calls per page load, each answer kept IM_LOW_TTL_MS.
    // 0.8.40: the lows live in the cache every part of the script shares (cachedImLow).
    let imChecked = null;      // location.search the budget was spent on
    let imSpent = 0;
    function imLowOf(itemId) {
      const hit = cachedImLow(itemId);
      return hit ? hit.low : null;
    }
    function wantsItemMarketLow(c, q, mode) {
      if (mode !== "bazaar" || !q || c.price == null || c.price <= 1) return false;
      if (q.buyPrice != null && c.price < q.buyPrice) return false;           // already blue
      if (!(q.marketValue > 0) || c.price > q.marketValue * 0.9) return false; // not cheap vs MV
      if (notSellingLine(q.stock, Date.now())) return false;                   // HOLD wins anyway
      const v = resaleVerdict({ mode, ask: c.price, marketValue: q.marketValue, sellAt: sellAtOf(c.itemId), resaleCap: resaleCapOf(c.itemId), market: sellMarketOf(c.itemId), stock: q.stock, quote: q }, Date.now());
      return !verdictIsGreen(v);
    }
    async function loadItemMarketLows(list) {
      const key = prefs().tornKey;
      if (!key) return false;
      if (imChecked !== location.search) { imChecked = location.search; imSpent = 0; }
      const mode = prefs().sellMode;
      const want = list.filter((c) => !cachedImLow(c.itemId) && wantsItemMarketLow(c, quotes.get(c.itemId), mode))
        .sort((a, b) => (a.price / quotes.get(a.itemId).marketValue) - (b.price / quotes.get(b.itemId).marketValue));
      let changed = false;
      for (const c of want) {
        if (imSpent >= IM_CHECKS_PER_PAGE) break;
        imSpent += 1;
        try {
          const r = await requestJson(`https://api.torn.com/v2/market/${c.itemId}/itemmarket?offset=0&comment=overseer&key=${encodeURIComponent(key)}`);
          if (r && r.error) break; // key problem or rate limit: stop for this page
          const env = (r && r.itemmarket) || r;
          rememberImLow(c.itemId, env && env.listings);
          changed = true;
        } catch { break; }
      }
      return changed;
    }

    async function loadDeals(list) {
      const wanted = [...new Set(list.map((c) => c.itemId))].filter((id) => !quotes.has(id) && !pending.has(id)).slice(0, 50);
      if (!wanted.length) return;
      // 0.8.40: answers under 5 minutes old (from any page or tab) are used as they are.
      const known = cachedQuotes(wanted);
      for (const [id, q] of known) quotes.set(id, q);
      const ids = wanted.filter((id) => !known.has(id));
      if (!ids.length) return;
      ids.forEach((id) => pending.add(id));
      try {
        // bazaars:false — only market value + your buy price; no W3b calls (needs TS-5 server flag;
        // an older server answers what it can and defers the rest, which we simply skip).
        const res = await callTrader("quote", { itemIds: ids, bazaars: false });
        for (const q of (res && res.items) || []) quotes.set(q.itemId, q);
        rememberQuotes((res && res.items) || []);
        for (const id of ids) if (!quotes.has(id)) quotes.set(id, null);
      } catch { for (const id of ids) quotes.set(id, null); }
      ids.forEach((id) => pending.delete(id));
    }

    /** Armor/weapons show a quality number ("46.60") on the card. One market value covers
     *  every quality, so a cheap piece is often just a weaker one — no "% of market" tag. */
    function hasQuality(card) {
      const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (/^\s*\d{1,3}\.\d{2}\s*$/.test(n.textContent)) return true;
      }
      return false;
    }

    function markDeals(list) {
      // 0.8.37: settings are read once per pass. They were read three times per listing, each
      // read pulling every stored setting and rebuilding the ignore list.
      const { dealPct, sellMode: mode, ignored } = prefs();
      for (const c of list) {
        const q = quotes.get(c.itemId);
        if (q === undefined || c.price == null) continue;
        // 0.8.8: re-marked when the price or a late item-market low changes, never twice for the same.
        const sig = `${c.price}:${q ? imLowOf(c.itemId) : "x"}:${mode}`;
        if (c.card.dataset.totrDeal === sig) continue;
        c.card.dataset.totrDeal = sig;
        c.card.querySelector(".totr-chip[data-totr-ui]")?.remove();
        c.card.style.boxShadow = "";
        if (!q || ignored.has(c.itemId)) continue;
        if (c.price <= 1) continue; // $1 listings are display/locked items, not deals
        let label = null; let cls = null;
        // 0.8.28: buy pages only point at deals — blue under your buy, green resale / below your cost.
        // A high sell-list target or stuck stock shows nothing here (fix those on Overseer).
        const v = resaleVerdict({ mode, ask: c.price, marketValue: q.marketValue, sellAt: sellAtOf(c.itemId), resaleCap: resaleCapOf(c.itemId), market: sellMarketOf(c.itemId), stock: q.stock, quote: q, itemMarketLow: imLowOf(c.itemId) }, Date.now());
        let title = null;
        // 0.7.12: under your buy is BLUE on every page (it was green here, blue on the grid).
        if (q.buyPrice != null && c.price < q.buyPrice) { label = "UNDER YOUR BUY"; cls = "buy"; title = notSellingLine(q.stock, Date.now()) || null; }
        else if (v && v.kind === "below_cost") { label = v.label; cls = "ok"; title = v.title; }
        else if (v && mode === "bazaar") { label = `RESELL +${fmtMoney(v.resale.profit)}`; cls = "ok"; title = v.title; }
        else if (!hasQuality(c.card) && marketPctDeal(mode, c.price, q.marketValue, dealPct, q.stock, Date.now()) != null) {
          const n = marketPctDeal(mode, c.price, q.marketValue, dealPct, q.stock, Date.now());
          label = `${n}% MV`; cls = "ok"; title = `${n}% of ${mvName(q.mvSource)}: at or under your deal line (${dealPct}%)`;
        }
        if (!label) continue;
        c.card.style.boxShadow = cls === "buy" ? "inset 0 0 0 3px #4c8dff" : "inset 0 0 0 3px #5fe0a6";
        c.card.querySelector("[data-testid='price']")?.after(el("span", { class: `totr-chip totr-chip--${cls}`, "data-totr-ui": "1", title: title || undefined }, label));
      }
    }

    /** Money on hand, from Torn's sidebar ("Money: $1,006,644"). Null if it can't be read. */
    function walletNow() {
      const node = document.getElementById("user-money");
      const attr = node && Number(node.getAttribute("data-money"));
      if (Number.isFinite(attr) && attr >= 0 && node.getAttribute("data-money") !== null) return attr;
      const hit = moneyIn(node);
      return hit ? hit.value : null;
    }

    /** "Max" next to the quantity box of an opened listing: fills as many as you can afford
     *  (all in stock if your money covers it). Fills the box only — you press Torn's Buy. */
    function addMaxButtons() {
      const scope = document.querySelector("[data-testid='bazaar-items']") || document;
      for (const buy of scope.querySelectorAll("button")) {
        if (!/^buy$/i.test((buy.textContent || "").trim()) || buy.closest("[data-totr-ui]")) continue;
        let box = buy.parentElement;
        let input = null;
        for (let i = 0; box && i < 5 && !input; i += 1, box = box.parentElement) {
          input = [...box.querySelectorAll("input")].find((x) => !x.closest("[data-totr-ui]") && x.type !== "hidden" && x.type !== "checkbox") || null;
          if (input) break;
        }
        if (!input || !box) continue;
        const holder = box.closest("[data-testid='item']") || box;
        // 0.8.6 (WO-83): the quantity box fills itself with as many as you can afford when the
        // listing opens — once, only while empty; a number you type is never overwritten.
        if (!input.dataset.totrPrefilled) {
          input.dataset.totrPrefilled = "1";
          // 0.8.29: the opened listing's price is "buy-item-price"; the closed card's is "price".
          const price = moneyIn(holder.querySelector("[data-testid='buy-item-price'], [data-testid='price']") || holder);
          // 0.8.29: Torn opens the box already holding 1 — that is its default, not something
          // the player typed (this runs once, as the listing opens), so 1 still gets the max.
          const current = /^\s*[01]?\s*$/.test(input.value) ? "" : input.value;
          const pre = price ? prefillQty(price.value, parseStock(holder.textContent), walletNow(), current) : null;
          if (pre) {
            if (pre.qty > 0) setNativeValue(input, pre.qty);
            const where = input.closest("label") || input.parentElement || box;
            where.appendChild(el("span", { class: "totr-maxline", "data-totr-ui": "1", title: pre.qty > 0 ? "Filled with as many as you can afford (all in stock if your money covers it). Change it if you want fewer — you still press Buy." : "Not even one at this price with the money on hand." }, pre.line));
          }
        }
        if (holder.querySelector(".totr-max")) continue;
        // Something on the listing already fills the max (Torn's green "fill max", or another
        // script's): a second Max would only sit on top of it.
        const otherMax = [...holder.querySelectorAll("button, a, span, div, label")].some((n) =>
          !n.closest("[data-totr-ui]") && n.children.length === 0 && isMaxLabel(n.textContent));
        if (otherMax) continue;
        // Torn's quantity/Buy column is too narrow to share, so Max sits on the
        // "(n in stock)" line on the left of the opened listing — the DEEPEST element holding
        // that text (it is not always a leaf: the number can be its own span). No stock line,
        // no Max: dropped into the narrow column it overlaps Torn's own controls.
        // 0.8.27: one in stock → nothing to max (the box already says 1), so no button.
        const inStock = parseStock(holder.textContent);
        if (inStock != null && inStock <= 1) continue;
        const stockLine = [...holder.querySelectorAll("*")].filter((n) =>
          !n.closest("[data-totr-ui]") && parseStock(n.textContent) != null &&
          ![...n.children].some((c) => parseStock(c.textContent) != null)
        )[0];
        if (!stockLine) continue;
        // 0.8.29: not a <button> — Torn styles buttons inside the "(n in stock)" line as its own
        // "?" help icon, so a real button there showed "?" instead of Max.
        const btn = el("totr-btn", { class: "totr-mini totr-max", role: "button", tabindex: "0", "data-totr-ui": "1", title: "Fill in as many as you can afford", style: "display:inline-block;box-sizing:border-box;height:18px;line-height:16px;padding:0 6px;margin:0 0 0 6px;vertical-align:middle;font-size:11px" }, "Max");
        btn.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); btn.click(); } });
        btn.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          const card = box.closest("[data-testid='item']") || box;
          const price = moneyIn(card.querySelector("[data-testid='buy-item-price'], [data-testid='price']") || card);
          const stock = parseStock(card.textContent);
          const money = walletNow();
          if (!price || money == null) { btn.textContent = "?"; btn.title = "Couldn't read the price or your money on this page."; return; }
          const qty = maxAffordable(price.value, stock, money);
          if (qty < 1) { btn.textContent = "Can't afford"; setTimeout(() => { btn.textContent = "Max"; }, 1500); return; }
          setNativeValue(input, qty);
        });
        // 0.8.27: on the same line as "(n in stock)", not under it — under it, the button fell
        // off the bottom of the opened listing (half hidden, clicks landing on the next card).
        stockLine.appendChild(btn);
      }
    }

    return {
      async onRoute() {
        addMaxButtons();
        const list = cards();
        if (!list.length) return;
        showArrival(list);
        if (!hasKey()) return;
        const key = location.search;
        if (dealsFor !== key) { dealsFor = key; quotes = new Map(); }
        placeSellModeBar(document.querySelector("[data-testid='bazaar-items']"));
        await loadDeals(list);
        if (prefs().sellMode === "bazaar") await loadSellAt(list.map((c) => c.itemId).slice(0, 100));
        markDeals(list);
        // 0.8.8 (WO-89): then the few live item-market lows, and re-mark what they changed.
        if (await loadItemMarketLows(list)) markDeals(cards());
      },
    };
  })();


  // --- Price check (TS-7) -----------------------------------------------------------------
  // One button on the item you are looking at → one panel: what it is listed for right now
  // (item market + bazaars), who is buying it and at what, and your own 90 days with it.
  // Same data as the site's Price check drawer (trader-price-check), through trader-script's
  // `price_check` action. Torn's item market is read HERE with your own key (the site keeps no
  // copy of it) and handed to the server, which merges and filters it exactly like the drawer.
  // Placement: a "Price check" button in Torn's own item info box (Items page, item market —
  // wherever that box opens), a "Check" button per trade line, and one in the bazaar strip.
  modules.priceCheck = (() => {
    const cache = new Map(); // itemId → { at, data }
    const CACHE_MS = 60_000;
    let seq = 0;

    async function readItemMarket(itemId) {
      const key = prefs().tornKey;
      if (!key) return { itemMarket: null, itemMarketError: "No Torn key saved in this script, so the item market can't be read." };
      try {
        const res = await requestJson(`https://api.torn.com/v2/market/${itemId}/itemmarket?offset=0&comment=overseer&key=${encodeURIComponent(key)}`);
        if (res && res.error) return { itemMarket: null, itemMarketError: `Torn: ${res.error.error || "error " + res.error.code}` };
        const env = (res && res.itemmarket) || res;
        if (!env || !Array.isArray(env.listings)) return { itemMarket: null, itemMarketError: "Torn answered in a shape this script does not recognise." };
        rememberImLow(itemId, env.listings); // 0.8.40: the buy-page chips can use this answer too
        // Only what the server reads: price + amount, capped — never the whole response.
        const listings = env.listings.slice(0, 100).map((l) => ({ price: Number(l.price), amount: Number(l.amount ?? l.quantity) }));
        return { itemMarket: { itemmarket: { listings } }, itemMarketError: null };
      } catch (err) {
        return { itemMarket: null, itemMarketError: String(err && err.message || err).replace(/key=[^&\s)]+/gi, "key=…") };
      }
    }

    async function load(itemId, force) {
      const hit = cache.get(itemId);
      if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.data;
      const market = await readItemMarket(itemId);
      const data = await callTrader("price_check", { itemId, ...market });
      cache.set(itemId, { at: Date.now(), data });
      return data;
    }

    const money = (n) => (n == null ? "—" : fmtMoney(n));
    // 0.8.43: a div, not an h4 — Torn's item market styles headings (huge grey titles).
    const sec = (title, ...kids) => el("div", { class: "totr-pc-sec" }, el("div", { class: "totr-pc-h" }, title), ...kids);
    const stat = (label, value) => el("div", null, el("span", { class: "totr-muted" }, label), el("strong", null, value));

    function sellingBlock(s) {
      if (!s) return sec("Selling now", el("div", { class: "totr-muted" }, "Not available."));
      const kids = [el("div", { class: "totr-pc-stats" }, stat("Item market low", money(s.marketLow)), stat("Bazaar low", money(s.bazaarLow)))];
      for (const r of s.rows || []) {
        const who = r.source === "bazaar"
          ? (r.sellerId ? el("a", { href: `https://www.torn.com/bazaar.php?userId=${r.sellerId}#/`, target: "_blank", rel: "noopener" }, r.sellerName || `#${r.sellerId}`) : (r.sellerName || "Bazaar"))
          : el("span", { class: "totr-muted" }, "Item market");
        kids.push(el("div", { class: "totr-pc-row" },
          el("span", { class: "totr-src" + (r.source === "market" ? " totr-src--market" : "") }, r.source === "market" ? "MARKET" : "BAZAAR"),
          el("span", { class: "grow" }, who),
          el("span", { class: "totr-muted" }, `× ${r.quantity}`),
          el("strong", { class: "totr-num" }, money(r.price))));
      }
      if (!(s.rows || []).length && !s.bazaarError && !s.marketError) kids.push(el("div", { class: "totr-muted" }, "Nobody is selling this right now."));
      if (s.hiddenDollarCount) kids.push(el("div", { class: "totr-muted" }, `${s.hiddenDollarCount} dollar-bazaar listing${s.hiddenDollarCount === 1 ? "" : "s"} hidden`));
      if (s.marketError) kids.push(el("div", { class: "totr-error" }, `Item market: ${s.marketError}`));
      if (s.bazaarError) kids.push(el("div", { class: "totr-error" }, `Bazaars: ${s.bazaarError}`));
      return sec("Selling now", ...kids);
    }

    function teLine(te) {
      if (!te) return null;
      if (te.kind === "contested") {
        const st = te.standing || {};
        const top = st.topRivalName ? ` · top ${st.topRivalName} ${money(st.topRivalPrice)}` : "";
        return `TE: you're #${st.rank ?? "?"}${top}`;
      }
      if (te.kind === "uncontested") return "TE: nobody beats you in the top 3";
      if (te.kind === "unknown") return "TE: not sure (last scan was partial)";
      return null; // not-covered / never-scanned: say nothing rather than guess
    }

    function buyingBlock(b) {
      if (!b) return sec("Buying now", el("div", { class: "totr-muted" }, "Not available."));
      const kids = [];
      if (b.w3bRows) {
        b.w3bRows.forEach((r, i) => kids.push(el("div", { class: "totr-pc-row" + (r.isYou ? " totr-pc-row--you" : "") },
          el("span", { class: "totr-muted" }, `#${i + 1}`),
          // 0.8.36: names open the trader's Torn profile.
          el("span", { class: "grow" }, r.isYou ? "You" : r.playerId
            ? el("a", { href: `https://www.torn.com/profiles.php?XID=${r.playerId}`, target: "_blank", rel: "noopener" }, r.name || `#${r.playerId}`)
            : (r.name || "Trader")),
          el("strong", { class: "totr-num" }, money(r.price)))));
        if (!b.w3bRows.length) kids.push(el("div", { class: "totr-muted" }, "Nobody on W3b is buying this."));
        const where = b.w3bRank != null
          ? `You're #${b.w3bRank} of ${b.w3bCount}` + (b.w3bGapToTop > 0 ? ` · ${money(b.w3bGapToTop)} below the top` : "")
          : (b.w3bPartial ? "You're not in the first page of W3b buyers" : "You're not buying this on W3b");
        kids.push(el("div", { class: "totr-muted" }, where));
      } else if (b.w3bError) kids.push(el("div", { class: "totr-error" }, `W3b: ${b.w3bError}`));
      const te = teLine(b.te);
      if (te) kids.push(el("div", { class: "totr-muted" }, te));
      // 0.8.36: Torn Exchange's top buyers and other Overseer traders, the Sell card's sources.
      const others = Array.isArray(b.otherBuyers) ? b.otherBuyers.slice(0, 6) : [];
      for (const o of others) {
        kids.push(el("div", { class: "totr-pc-row" },
          el("span", { class: "totr-src" + (o.source === "te" ? " totr-src--market" : "") }, o.source === "te" ? "TE" : "OVERSEER"),
          el("span", { class: "grow" }, o.playerId
            ? el("a", { href: `https://www.torn.com/profiles.php?XID=${o.playerId}`, target: "_blank", rel: "noopener" }, o.name || `#${o.playerId}`)
            : (o.name || "Trader")),
          el("strong", { class: "totr-num" }, money(o.price))));
      }
      return sec("Buying now", ...kids);
    }

    function historyBlock(h) {
      if (!h) return sec("Your history", el("div", { class: "totr-muted" }, "Not available."));
      if (!h.boughtUnits && !h.soldUnits && !h.onHand) return sec(`Your history (${h.windowDays} days)`, el("div", { class: "totr-muted" }, `No trades of this item in ${h.windowDays} days.`));
      const kids = [el("div", { class: "totr-pc-stats" },
        stat("Acquired", `${h.boughtUnits}${h.medianCost != null ? " @ " + money(h.medianCost) : ""}`),
        stat("Sold", `${h.soldUnits}${h.medianSale != null ? " @ " + money(h.medianSale) : ""}`),
        h.realizedProfit != null ? stat("Profit", money(h.realizedProfit)) : null,
        // 0.8.9: what the stock still on hand cost — the "paid" figure on the bazaar Manage row.
        h.onHand > 0 && h.onHandCostEach != null ? stat("On hand", `${h.onHand} @ ${money(h.onHandCostEach)}`) : null)];
      const stock = [`On hand ${h.onHand}`];
      if (h.sellPerDay) stock.push(`sells ~${Math.round(h.sellPerDay * 10) / 10}/day`);
      if (h.daysOfStock != null) stock.push(`≈ ${Math.round(h.daysOfStock)} days of stock`);
      kids.push(el("div", { class: "totr-muted" }, stock.join(" · ")));
      for (const m of (h.recent || []).slice(0, 5)) {
        kids.push(el("div", { class: "totr-pc-row" },
          el("span", { class: "totr-src" + (m.kind === "sold" ? " totr-src--market" : "") }, m.kind === "sold" ? "SOLD" : "IN"),
          el("span", { class: "grow" }, `${m.qty} · ${m.counterparty || m.channel || ""}`),
          el("strong", { class: "totr-num" }, money(m.priceEach))));
      }
      if (h.truncated) kids.push(el("div", { class: "totr-muted" }, "Partial — more history than one read holds."));
      return sec(`Your history (${h.windowDays} days)`, ...kids);
    }

    function render(panel, d, opts) {
      const row = d.row;
      const pills = [el("span", { class: "totr-pill totr-pill--info" }, "Price check")];
      const head = el("div", { class: "totr-head" }, ...pills,
        el("span", { class: "totr-muted" }, `Market value ${money(d.snapshot && d.snapshot.marketPrice)}`),
        netAfterFee(d.snapshot && d.snapshot.marketPrice) != null ? el("span", { class: "totr-muted", title: "What a sale at market value pays you after Torn's 5% item market fee." }, `· ${money(netAfterFee(d.snapshot.marketPrice))} after 5% fee`) : null,
        el("span", { class: "totr-muted" }, row ? (row.lastPublishedPrice != null ? `· You buy at ${money(row.lastPublishedPrice)}` : "· On your list, not published yet") : "· Not on your pricelist"),
        d.trend && d.trend.median != null ? el("span", { class: "totr-muted" }, `· ${d.trend.windowDays}-day median ${money(d.trend.median)}${d.trend.changePct != null ? ` (${d.trend.changePct > 0 ? "+" : ""}${Math.round(d.trend.changePct)}%)` : ""}`) : null,
        el("button", { class: "totr-mini", type: "button", style: "margin-left:auto", onclick: () => open(opts.itemId, panel, opts, true) }, "Refresh"),
        el("button", { class: "totr-mini", type: "button", "aria-label": "Close", onclick: () => panel.remove() }, "✕"),
        el("div", { class: "totr-title", style: "font-size:15px" }, d.itemName || opts.name || `Item #${opts.itemId}`));
      const body = el("div", { class: "totr-body" });
      if (opts.quality) body.append(el("div", { class: "totr-muted" }, "Weapons and armor vary by quality and bonus — these prices ignore both."));
      if (d.reprice && d.reprice.managed) body.append(el("div", { class: "totr-muted" }, `Auto-reprice manages this row${d.reprice.maxMovePct != null ? ` (moves up to ${d.reprice.maxMovePct}%)` : ""}${d.reprice.pausedReason ? " — paused: " + d.reprice.pausedReason : ""}.`));
      body.append(el("div", { class: "totr-pc-grid" }, sellingBlock(d.sellingNow), buyingBlock(d.buyingNow), historyBlock(d.history)));
      panel.replaceChildren(head, body);
    }

    async function open(itemId, panel, opts, force) {
      const my = ++seq;
      panel.dataset.req = String(my);
      const askKey = (error) => panel.replaceChildren(el("div", { class: "totr-head" },
        el("span", { class: "totr-pill totr-pill--info" }, "Price check"),
        el("button", { class: "totr-mini", type: "button", style: "margin-left:auto", "aria-label": "Close", onclick: () => panel.remove() }, "✕")),
        el("div", { class: "totr-body" }, keyEntry(() => open(itemId, panel, opts, true), error)));
      if (!hasKey()) { askKey(); return; }
      panel.replaceChildren(el("div", { class: "totr-body" }, el("span", { class: "totr-muted" }, "Checking prices…")));
      try {
        const d = await load(itemId, force);
        if (panel.dataset.req !== String(my)) return; // a newer check replaced this one
        render(panel, d, { ...opts, itemId });
      } catch (err) {
        if (panel.dataset.req !== String(my)) return;
        if (BAD_KEY_RE.test(String(err && err.message))) { forgetKey(); cache.clear(); askKey(err.message); return; }
        const msg = err && err.status === 402 ? "Price check needs an Overseer Trading subscription."
          : err && err.status === 429 ? (err.message || "Too many price checks in a minute — give it a moment.")
          : (err && err.message) || String(err);
        panel.replaceChildren(el("div", { class: "totr-body" }, el("span", { class: "totr-error" }, msg),
          el("button", { class: "totr-mini", type: "button", onclick: () => panel.remove() }, "Close")));
      }
    }

    // Torn's bazaar lists place each row at a fixed height (absolutely positioned or clipped),
    // so a panel dropped in after a row sits BEHIND the rows below it. There the panel floats
    // above the page instead, just under the row, like the $ popup.
    let floating = null;
    function closeFloating() {
      if (floating) { floating.remove(); floating = null; }
      document.removeEventListener("keydown", onFloatKey, true);
    }
    function onFloatKey(e) { if (e.key === "Escape") closeFloating(); }
    function needsFloat(anchor) {
      for (let n = anchor, i = 0; n && n !== document.body && i < 4; n = n.parentElement, i++) {
        const cs = getComputedStyle(n);
        if (cs.position === "absolute" || cs.position === "fixed" || cs.transform !== "none") return true;
      }
      // 0.8.43: the item market's info box is a fixed-height, clipped panel — a panel inside it
      // was cut off after a few lines. Any clipping ancestor (overflow not visible) → float.
      for (let n = anchor.parentElement, i = 0; n && n !== document.body && n !== document.documentElement && i < 10; n = n.parentElement, i++) {
        const cs = getComputedStyle(n);
        if (/(hidden|auto|scroll|clip)/.test(cs.overflowY + " " + cs.overflowX)) return true;
      }
      return false;
    }

    /** Open (or close, if already open) the panel for `itemId` right after `anchor`. */
    function toggle(itemId, anchor, opts = {}) {
      if (!itemId || !anchor) return;
      if (opts.float || needsFloat(anchor)) {
        const same = floating && floating.isConnected && floating.dataset.item === String(itemId);
        closeFloating();
        if (same) return;
        const rect = anchor.getBoundingClientRect();
        const vw = document.documentElement.clientWidth;
        const width = Math.min(Math.max(rect.width, 560), vw - 16);
        const panel = el("div", { class: "totr totr-pc totr-pc--float", "data-totr-ui": "1", "data-item": String(itemId) });
        panel.style.top = `${Math.round(window.scrollY + rect.bottom + 4)}px`;
        panel.style.left = `${Math.round(window.scrollX + Math.max(8, Math.min(rect.left, vw - width - 8)))}px`;
        panel.style.width = `${Math.round(width)}px`;
        document.body.append(panel);
        floating = panel;
        document.addEventListener("keydown", onFloatKey, true);
        open(itemId, panel, opts, false);
        return;
      }
      const next = anchor.nextElementSibling;
      if (next && next.classList.contains("totr-pc") && next.dataset.item === String(itemId)) { next.remove(); return; }
      if (next && next.classList.contains("totr-pc")) next.remove();
      const panel = el("div", { class: "totr totr-pc", "data-totr-ui": "1", "data-item": String(itemId) });
      anchor.insertAdjacentElement("afterend", panel);
      open(itemId, panel, opts, false);
    }

    // Torn's item info box: the panel with "Value:" / "Circ:" and the item picture. Found by
    // its labels, not class names, so it works wherever Torn opens it.
    function infoBoxes() {
      const out = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!/^\s*Circ:\s*$/.test(n.textContent)) continue;
        let box = n.parentElement;
        while (box && box !== document.body && !box.querySelector("img[src*='/images/items/']")) box = box.parentElement;
        if (!box || box === document.body || box.closest(".totr") || out.includes(box)) continue;
        // Exactly one item pictured, or we climbed into a list of items and can't tell which.
        const ids = new Set([...box.querySelectorAll("img[src*='/images/items/']")]
          .map((img) => (img.getAttribute("src").match(/\/images\/items\/(\d+)\//) || [])[1]).filter(Boolean));
        if (ids.size !== 1) continue;
        out.push({ box, itemId: Number([...ids][0]), quality: /Quality:/.test(box.textContent || "") });
      }
      // Torn can render the box twice, one nested inside the other (or a hidden copy). A bar in
      // the inner one sits inside the picture/stats layout and pushes the stats out of view, so
      // keep only the outermost visible box.
      return out.filter(({ box }) => box.getClientRects().length > 0
        && !out.some((o) => o.box !== box && o.box.contains(box)));
    }

    function scan() {
      const boxes = infoBoxes();
      // Drop bars left in boxes we no longer use (and the panel each one opened).
      for (const bar of document.querySelectorAll(".totr-pcbar")) {
        if (boxes.some((b) => b.box === bar.parentElement)) continue;
        const next = bar.nextElementSibling;
        if (next && next.classList.contains("totr-pc")) next.remove();
        bar.remove();
      }
      for (const { box, itemId, quality } of boxes) {
        const existing = box.querySelector(":scope > .totr-pcbar");
        if (existing && existing.dataset.item === String(itemId)) continue;
        if (existing) existing.remove();
        const bar = el("div", { class: "totr-pcbar", "data-totr-ui": "1", "data-item": String(itemId) });
        bar.append(el("button", { class: "totr-pcbtn", type: "button", onclick: () => toggle(itemId, bar, { quality }) }, "Price check"));
        box.prepend(bar);
      }
    }

    return { toggle, scan };
  })();


  // --- Stocks (WO-48, docs/trading-stocks-plan.md) ----------------------------------------
  // page.php?sid=stocks. Free: after-fee verdict per holding, lot lines, Fill the profitable
  // shares, the perk warning on the sell box, and four portfolio tiles — all from the player's
  // own key, straight to api.torn.com. Trading: profit from real sales (Torn log, synced
  // server-side), via trader-script `stock_stats`. Fills one box at most; never presses Sell.
  //
  // VERIFY: the stock page's markup has not been captured. Everything is found by visible text
  // ("(MCS)", "How many shares would you like to sell?", "SELL", the lot's share count), never
  // hashed class names, and the panel lists every holding itself — so a label that cannot find
  // its row costs only the label.
  modules.stocks = (() => {
    const PORTFOLIO_MS = 60_000; // prices tick every minute
    const DAY_CHANGE_MS = 5 * 60_000;
    const STATS_MS = 60_000;
    const PERIODS = [["today", "Today"], ["7d", "7 days"], ["30d", "30 days"]];
    const SHOWN_TRADES = 20;

    let data = null; // { at, user, torn, prices, error }
    let loading = false;
    let dayChange = new Map();
    let dayAt = 0;
    let dayLoading = false;
    let period = "today";
    const stats = new Map(); // period → { at, res, error, status }
    let statsLoading = false;
    let holdingsOpen = false;

    const maskKey = (m) => String(m).replace(/key=[^&\s)]+/gi, "key=…");
    const apiUrl = (path, key) => `https://api.torn.com/v2/${path}?comment=overseer&key=${encodeURIComponent(key)}`;
    const tornError = (res) => (res && res.error ? `Torn: ${res.error.error || "error " + res.error.code}` : null);
    const fmtInt = (n) => Math.round(Number(n)).toLocaleString("en-US");
    const fmtPrice = (n) => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const signed = (n) => (n > 0 ? "+" : n < 0 ? "−" : "") + fmtMoney(Math.abs(n));
    const short = (n) => {
      const a = Math.abs(n);
      const s = a >= 1e9 ? `$${(a / 1e9).toFixed(2)}b` : a >= 1e6 ? `$${(a / 1e6).toFixed(2)}m` : a >= 1e4 ? `$${(a / 1e3).toFixed(1)}k` : fmtMoney(a);
      return (n > 0 ? "+" : n < 0 ? "−" : "") + s;
    };
    const acronymOf = (id) => {
      const t = data && data.torn && data.torn.get(Number(id));
      return t && t.acronym ? t.acronym : `#${id}`;
    };
    const holdings = () => ((data && data.user) || []).filter((s) => Number(s.shares) > 0);

    // ── data ──────────────────────────────────────────────────────────────────────────
    async function loadPortfolio(force) {
      if (loading || (!force && data && Date.now() - data.at < PORTFOLIO_MS)) return;
      const key = prefs().tornKey;
      if (!key) { data = { at: Date.now(), error: "nokey" }; render(); return; }
      loading = true;
      try {
        const [u, t] = await Promise.all([requestJson(apiUrl("user/stocks", key)), requestJson(apiUrl("torn/stocks", key))]);
        const err = tornError(u) || tornError(t);
        if (err) {
          data = { at: Date.now(), error: /error 16|access level/i.test(err) ? "Torn says this key can't read your stocks — it needs Limited access." : err };
        } else {
          const torn = new Map(((t && t.stocks) || []).map((s) => [Number(s.id), s]));
          const prices = new Map([...torn.values()].map((s) => [Number(s.id), Number(s.market && s.market.price)]));
          data = { at: Date.now(), user: Array.isArray(u && u.stocks) ? u.stocks : [], torn, prices, error: null };
        }
      } catch (e) {
        data = { at: Date.now(), error: maskKey(e && e.message || e) };
      } finally {
        loading = false;
        render();
      }
    }

    async function loadDayChanges() {
      if (dayLoading || !data || !data.user || Date.now() - dayAt < DAY_CHANGE_MS) return;
      const key = prefs().tornKey;
      if (!key) return;
      dayLoading = true;
      const next = new Map();
      for (const s of holdings()) {
        try {
          const r = await requestJson(apiUrl(`torn/${Number(s.id)}/stocks`, key));
          const day = r && r.stocks && r.stocks.chart && r.stocks.chart.performance && r.stocks.chart.performance.last_day;
          if (day && Number.isFinite(Number(day.change))) next.set(Number(s.id), Number(day.change));
        } catch { /* partial is fine — the tile says so */ }
      }
      dayChange = next;
      dayAt = Date.now();
      dayLoading = false;
      render();
    }

    async function loadStats(force) {
      const cur = stats.get(period);
      if (statsLoading || !hasKey() || (!force && cur && Date.now() - cur.at < STATS_MS)) return;
      statsLoading = true;
      const p = period;
      try {
        stats.set(p, { at: Date.now(), res: await callTrader("stock_stats", { period: p }), error: null, status: 200 });
      } catch (e) {
        const msg = e && e.message || String(e);
        if (BAD_KEY_RE.test(msg)) forgetKey();
        stats.set(p, { at: Date.now(), res: null, error: /Unknown action/i.test(msg) ? "arrives with the next Overseer update" : msg, status: e && e.status || null });
      } finally {
        statsLoading = false;
        render();
        // The player switched period while this one loaded: load theirs now, not on some later page change.
        if (p !== period) loadStats(false);
      }
    }

    // ── finding Torn's page by its visible text ───────────────────────────────────────
    function pageRoot() {
      return document.querySelector("#mainContainer .content-wrapper") || document.querySelector(".content-wrapper") || document.body;
    }
    /** Every visible text node of Torn's own page, read ONCE per pass (not once per lookup). */
    let passTexts = null;
    function allTexts() {
      if (passTexts) return passTexts;
      passTexts = [];
      const w = document.createTreeWalker(pageRoot(), NodeFilter.SHOW_TEXT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        if (!n.textContent.trim() || (n.parentElement && n.parentElement.closest(".totr, [data-totr-ui], script, style"))) continue;
        passTexts.push(n);
      }
      return passTexts;
    }
    function textNodes(re) {
      return allTexts().filter((n) => re.test(n.textContent));
    }
    /** Stock name elements by id: the element whose text starts "(MCS)". */
    function nameElements() {
      const byAcr = new Map([...((data && data.torn) || new Map()).values()].map((t) => [t.acronym, Number(t.id)]));
      const out = new Map();
      for (const n of textNodes(/^\s*\(([A-Z]{2,4})\)/)) {
        const id = byAcr.get(n.textContent.trim().match(/^\(([A-Z]{2,4})\)/)[1]);
        if (id && !out.has(id)) out.set(id, n.parentElement);
      }
      return out;
    }
    const before = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    // ── labels on Torn's rows ─────────────────────────────────────────────────────────
    function setLine(id, makeAt, cls, text, title) {
      let line = document.getElementById(id);
      const sig = `${cls}|${text}`;
      if (line && line.isConnected && line.dataset.sig === sig) return;
      if (line) line.remove();
      line = el("div", { id, class: `totr-stk-chip totr-stk-chip--${cls}`, "data-totr-ui": "1", "data-sig": sig, title: title || null }, text);
      makeAt(line);
    }

    function decorateRows(names) {
      for (const s of holdings()) {
        const id = Number(s.id);
        const nameEl = names.get(id);
        const price = data.prices.get(id);
        if (!nameEl || !(price > 0)) continue;
        const v = stockVerdict(s, price);
        let cls; let text;
        if (v.perk) { cls = "muted"; text = "perk active — not checked"; }
        else if (v.profitableLots > 0) { cls = "ok"; text = `${signed(v.netIfSoldProfitable)} after fee · ${v.profitableLots} of ${v.lots.length} lots`; }
        else if (v.nearestBreakeven != null) { cls = "info"; text = `after fee ${signed(v.netIfSoldAll)} · breakeven ${fmtPrice(v.nearestBreakeven)} (+${(((v.nearestBreakeven - price) / price) * 100).toFixed(2)}%)`; }
        else continue;
        setLine(`totr-stk-row-${id}`, (line) => nameEl.insertAdjacentElement("afterend", line), cls, text,
          "Overseer: what selling would really pay after Torn's 0.1% fee, which Torn's Profit column leaves out.");
      }
    }

    function decorateLots() {
      const used = new Set(); // two identical lots must label two rows, not the first one twice
      const exactText = new Map();
      for (const n of allTexts()) {
        const t = n.textContent.trim();
        if (!exactText.has(t)) exactText.set(t, []);
        exactText.get(t).push(n);
      }
      for (const s of holdings()) {
        const id = Number(s.id);
        const price = data.prices.get(id);
        if (!(price > 0)) continue;
        const v = stockVerdict(s, price);
        if (v.perk) continue;
        for (const lot of v.lots) {
          const lineId = `totr-stk-lot-${lot.id}`;
          const boughtText = fmtPrice(lot.bought);
          const rowFor = (n) => {
            let r = n.parentElement;
            for (let i = 0; i < 5 && r; i++, r = r.parentElement) if (r.textContent.includes(boughtText) && r.textContent.length < 400) return r;
            return null;
          };
          const row = (exactText.get(fmtInt(lot.shares)) || []).map(rowFor).find((r) => r && !used.has(r));
          if (!row) continue;
          used.add(row);
          const text = lot.profitable
            ? `after fee ${signed(lot.net)} — in profit`
            : `after fee ${signed(lot.net)} · breakeven ${fmtPrice(lot.breakeven)}`;
          setLine(lineId, (line) => {
            if (row.tagName === "TR") {
              const tr = el("tr", { id: lineId, "data-totr-ui": "1", "data-sig": line.dataset.sig }, el("td", { colspan: "99" }, line));
              line.removeAttribute("id");
              row.insertAdjacentElement("afterend", tr);
            } else row.insertAdjacentElement("afterend", line);
          }, lot.profitable ? "ok" : "muted", text);
        }
      }
    }

    /** Torn's sell box: its input, its SELL button, and which stock it belongs to. */
    function sellBoxes(names) {
      const out = [];
      for (const n of textNodes(/How many shares would you like to sell\?/i)) {
        let box = n.parentElement;
        let button = null;
        for (let i = 0; i < 6 && box; i++, box = box.parentElement) {
          button = [...box.querySelectorAll("button, input[type='submit'], a")].find((b) => /^\s*sell\s*$/i.test(b.textContent || b.value || ""));
          if (button) break;
        }
        if (!box || !button) continue;
        // Torn's own share box is the last input BEFORE its SELL button (TornTools adds one after).
        const input = [...box.querySelectorAll("input:not([type='hidden'])")].filter((i) => before(i, button) && !i.closest("[data-totr-ui]")).pop();
        if (!input) continue;
        // The stock is the last name BEFORE the "How many shares…" text. Not before `box`: the
        // climb to the SELL button can reach a container holding the row's own name, and
        // compareDocumentPosition then says "contains", which is not "follows" — the box would be
        // pinned on the stock ABOVE, and Fill would type its count into the wrong sell box.
        let stockId = null;
        for (const [id, nameEl] of names) if (before(nameEl, n) && (stockId == null || before(names.get(stockId), nameEl))) stockId = id;
        if (stockId != null) out.push({ box, input, stockId });
      }
      return out;
    }

    function decorateSellBoxes(names) {
      for (const { box, input, stockId } of sellBoxes(names)) {
        const stock = holdings().find((s) => Number(s.id) === stockId);
        const price = data.prices.get(stockId);
        if (!stock || !(price > 0)) continue;
        const t = data.torn.get(stockId);
        const requirement = t && t.bonus ? Number(t.bonus.requirement) : null;
        const v = stockVerdict(stock, price);
        const helperId = `totr-stk-sell-${stockId}`;
        let helper = document.getElementById(helperId);
        if (!helper || !helper.isConnected) {
          helper?.remove();
          helper = el("div", { id: helperId, class: "totr totr-stk-sell", "data-totr-ui": "1" });
          box.insertAdjacentElement("afterend", helper);
        }
        // The listener calls whatever the latest decorate left here, so a price tick never
        // leaves the preview working from an old price.
        input.totrStkPaint = () => paintSell(helper, stock, price, requirement, v, input);
        if (!input.dataset.totrStk) {
          input.dataset.totrStk = "1";
          input.addEventListener("input", () => input.totrStkPaint && input.totrStkPaint());
        }
        input.totrStkPaint();
      }
    }

    function paintSell(helper, stock, price, requirement, v, input) {
      const qty = Number(String(input.value || "").replace(/[^0-9]/g, "")) || 0;
      const parts = [];
      if (!v.perk) {
        if (v.newestFirstCount > 0) {
          parts.push(el("button", { class: "totr-btn totr-btn--primary", type: "button", onclick: () => { setNativeValue(input, v.newestFirstCount); paintSell(helper, stock, price, requirement, v, input); } },
            `Fill ${fmtInt(v.newestFirstCount)} ${acronymOf(stock.id)} shares (${signed(v.netIfSoldProfitable)} after fee)`));
        } else if (v.profitableLots > 0) {
          parts.push(el("div", { class: "totr-muted" }, `${v.profitableLots} lot${v.profitableLots === 1 ? "" : "s"} in profit, but not the newest — Torn sells newest first when you type a number, so sell those lot by lot with Torn's Sell links.`));
        } else if (v.nearestBreakeven != null) {
          parts.push(el("div", { class: "totr-muted" }, `No lot is in profit after the 0.1% fee yet — the nearest breaks even at ${fmtPrice(v.nearestBreakeven)}.`));
        }
      }
      if (qty > 0) {
        const preview = sellPreview(stock, price, qty);
        const warn = perkWarning(stock, requirement, qty);
        if (warn) {
          const t = data.torn.get(Number(stock.id));
          const perkName = t && t.bonus ? t.bonus.description : "this stock's perk";
          const days = stock.bonus && !stock.bonus.available && Number(stock.bonus.frequency) > 0
            ? ` The next one is due in ${Math.max(0, Number(stock.bonus.frequency) - Number(stock.bonus.progress || 0))} days.` : "";
          parts.push(el("div", { class: "totr-stk-warn" },
            el("strong", null, warn.after === 0 ? `You'd lose the ${perkName} perk` : `You'd drop from increment ${warn.held} to ${warn.after}`),
            el("div", null, `Selling ${fmtInt(qty)} leaves you ${fmtInt(warn.left)} shares, under the ${fmtInt(warn.needed)} it needs.${days}`)));
        }
        if (preview) {
          parts.push(el("div", { class: "totr-muted" }, `After the 0.1% fee (${fmtMoney(preview.fee)}) you get ${fmtMoney(preview.payout)} · `,
            el("span", { class: preview.net >= 0 ? "totr-stk-pos" : "totr-stk-neg" }, `${signed(preview.net)} vs what those shares cost`)));
        }
      }
      if (parts.length === 0) { helper.replaceChildren(); helper.hidden = true; return; }
      helper.hidden = false;
      helper.replaceChildren(...parts);
    }

    // ── the Overseer panel ────────────────────────────────────────────────────────────
    function panelAnchor(names) {
      const header = textNodes(/^\s*Stock Name\s*$/)[0];
      const first = [...names.values()].sort((a, b) => (before(a, b) ? -1 : 1))[0];
      if (header && first) {
        let box = header.parentElement;
        while (box && !box.contains(first)) box = box.parentElement;
        if (box && box !== pageRoot()) {
          // The child of `box` that holds the header: insert the panel just above it.
          let top = header.parentElement;
          while (top.parentElement && top.parentElement !== box) top = top.parentElement;
          return top;
        }
      }
      return null;
    }

    function ensurePanel(names) {
      let panel = document.getElementById("totr-stocks");
      if (!panel || !panel.isConnected) {
        panel?.remove();
        panel = el("div", { id: "totr-stocks", class: "totr" });
        pageRoot().prepend(panel);
        render();
      }
      // The list can only be found once the stock names are known (they come with the data),
      // so a panel parked at the top moves above the list the first time it can — once.
      if (panel.dataset.anchored !== "1") {
        const anchor = panelAnchor(names);
        if (anchor) {
          anchor.insertAdjacentElement("beforebegin", panel);
          panel.dataset.anchored = "1";
        }
      }
      return panel;
    }

    const tile = (label, value, sub, cls) =>
      el("div", { class: "totr-stk-tile" + (cls ? ` totr-stk-tile--${cls}` : "") },
        el("span", { class: "totr-stk-label" }, label),
        el("strong", { class: "totr-stk-value" }, value),
        sub ? el("span", { class: "totr-muted" }, sub) : null);

    function tradingTiles() {
      const cur = stats.get(period);
      if (!hasKey()) return [];
      if (!cur) return [tile("Profit · after fees", "…", "reading your Torn log")];
      if (cur.status === 402) {
        return [el("div", { class: "totr-stk-tile totr-stk-tile--locked" },
          el("span", { class: "totr-stk-label" }, "Profit · fees · best & worst · average hold"),
          el("span", null, "Profit from your real buys and sells, read from your Torn log."),
          el("a", { href: `${SITE_URL}/trading`, target: "_blank", rel: "noopener" }, "Get Trading on tornoverseer.com"))];
      }
      if (cur.error) return [tile("Profit · after fees", "—", cur.error)];
      const r = cur.res || {};
      if (!r.logConnected) {
        return [el("div", { class: "totr-stk-tile totr-stk-tile--locked" },
          el("span", { class: "totr-stk-label" }, "Profit from your stock sales"),
          el("span", null, "Connect your Overseer Ledger key on the Trading page — profit, fees and hold times then sync from your Torn log."),
          el("a", { href: `${SITE_URL}/trading`, target: "_blank", rel: "noopener" }, "Open the Trading page"))];
      }
      const st = r.stats || {};
      const out = [
        tile("Profit · after fees", signed(st.profit || 0), `${st.sales || 0} sale${st.sales === 1 ? "" : "s"} · ${st.inProfit || 0} in profit, ${st.atLoss || 0} at a loss`, (st.profit || 0) >= 0 ? "ok" : "bad"),
        tile("Fees paid", fmtMoney(st.fees || 0), st.soldWorth ? `on ${short(st.soldWorth).replace(/^\+/, "")} of sales` : "0.1% of every sale, rounded up"),
        tile("Average hold", st.avgHoldDays == null ? "—" : `≈ ${st.avgHoldDays < 1 ? (st.avgHoldDays * 24).toFixed(1) + " h" : st.avgHoldDays.toFixed(1) + " days"}`,
          st.holdUnknownSales ? `${st.holdUnknownSales} sale(s) older than the synced history` : "bought → sold, newest lot first"),
      ];
      if (st.best) out.push(tile("Best trade", `${acronymOf(st.best.stockId)} ${signed(st.best.netProfit)}`, `${fmtInt(st.best.shares)} @ ${fmtPrice(st.best.price)}`, "ok"));
      if (st.worst) out.push(tile("Worst trade", `${acronymOf(st.worst.stockId)} ${signed(st.worst.netProfit)}`, `${fmtInt(st.worst.shares)} @ ${fmtPrice(st.worst.price)}`, "bad"));
      return out;
    }

    function freeTiles() {
      if (!data || !data.user) return [];
      const sum = portfolioSummary(data.user, data.prices, data.torn, dayChange);
      if (sum.owned === 0) return [tile("Your stocks", "none held", "nothing to check")];
      const out = [
        tile("If you sold everything now", `≈ ${short(sum.soldAllNow)}`, `before the fee: ${short(sum.gross)}`, sum.soldAllNow >= 0 ? null : "bad"),
      ];
      if (sum.closest) {
        out.push(tile("Closest to profit", `${acronymOf(sum.closest.id)} +${fmtPrice(sum.closest.gap)}`,
          `needs ${fmtPrice(sum.closest.target)} (+${((sum.closest.gap / sum.closest.price) * 100).toFixed(2)}%)`, "warn"));
      }
      const next = sum.nextPerk ? `next: ${acronymOf(sum.nextPerk.id)}${sum.nextPerk.description ? " " + sum.nextPerk.description : ""} in ${sum.nextPerk.days} day${sum.nextPerk.days === 1 ? "" : "s"}` : "";
      out.push(tile("Perks", `${sum.perksReady} ready to collect`, next));
      out.push(tile("24h price move", sum.priceMove == null ? "…" : short(sum.priceMove),
        sum.priceMoveComplete ? "your shares × each stock's 24h change" : "some stocks still loading", sum.priceMove == null ? null : sum.priceMove >= 0 ? "ok" : "bad"));
      return out;
    }

    function holdingsTable() {
      const rows = holdings().map((s) => {
        const id = Number(s.id);
        const price = data.prices.get(id);
        const v = price > 0 ? stockVerdict(s, price) : null;
        const status = !v ? "no price"
          : v.perk ? "perk active — not checked"
          : v.profitableLots > 0 ? `${signed(v.netIfSoldProfitable)} after fee on ${v.profitableLots} of ${v.lots.length} lots`
          : v.nearestBreakeven != null ? `${signed(v.netIfSoldAll)} after fee · breakeven ${fmtPrice(v.nearestBreakeven)}` : "—";
        return el("div", { class: "totr-stk-hrow" + (v && !v.perk && v.profitableLots > 0 ? " totr-stk-hrow--ok" : "") },
          el("span", null, acronymOf(id)), el("span", { class: "totr-num" }, fmtInt(s.shares)), el("span", { class: "totr-num" }, price > 0 ? fmtPrice(price) : "—"), el("span", null, status));
      });
      if (rows.length === 0) return null;
      const details = el("details", { class: "totr-stk-details", open: holdingsOpen || null },
        el("summary", null, `Your ${rows.length} holding${rows.length === 1 ? "" : "s"} after the fee`), ...rows);
      details.addEventListener("toggle", () => { holdingsOpen = details.open; });
      return details;
    }

    function tradesTable() {
      const cur = stats.get(period);
      const st = cur && cur.res && cur.res.stats;
      if (!st || !Array.isArray(st.trades) || st.trades.length === 0) return null;
      const when = (iso) => {
        const d = new Date(iso);
        const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
        return period === "today" ? hm : `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")} ${hm}`;
      };
      const rows = st.trades.slice(0, SHOWN_TRADES).map((t) =>
        el("div", { class: "totr-stk-trow" + (t.side === "sell" ? " totr-stk-trow--sell" : "") },
          el("span", { class: "totr-muted" }, when(t.ts)),
          el("span", { class: t.side === "sell" ? "totr-stk-pos" : "totr-stk-buy" }, t.side === "sell" ? "Sell" : "Buy"),
          el("span", null, acronymOf(t.stockId)),
          el("span", { class: "totr-num" }, fmtInt(t.shares)),
          el("span", { class: "totr-num" }, fmtPrice(t.price)),
          el("span", { class: "totr-num" }, t.fees == null ? "—" : fmtMoney(t.fees)),
          el("span", { class: "totr-num" }, t.side === "sell" ? `+${fmtMoney(t.worth)}` : `−${fmtMoney(t.worth)}`),
          el("span", { class: "totr-num " + (t.netProfit == null ? "totr-muted" : t.netProfit >= 0 ? "totr-stk-pos" : "totr-stk-neg") }, t.netProfit == null ? "open lot" : signed(t.netProfit))));
      const more = st.trades.length > SHOWN_TRADES || st.tradesTruncated ? el("div", { class: "totr-muted" }, `Showing the newest ${SHOWN_TRADES} of ${st.buys + st.sales} trades.`) : null;
      return el("div", { class: "totr-stk-trades" },
        el("h4", null, period === "today" ? "Today's trades" : `Trades · last ${period === "7d" ? "7" : "30"} days`),
        el("div", { class: "totr-stk-trow totr-stk-trow--head" }, ...["Time (TCT)", "Side", "Stock", "Shares", "Price", "Fee", "Cash", "Profit"].map((h) => el("span", null, h))),
        ...rows, more);
    }

    function render() {
      const panel = document.getElementById("totr-stocks");
      if (!panel) return;
      const head = el("div", { class: "totr-head" },
        el("span", { class: "totr-pill totr-pill--info" }, "Overseer"),
        el("strong", { style: "font-size:16px" }, "Your stocks"),
        el("span", { class: "totr-muted" }, "Torn City time"),
        el("div", { class: "totr-stk-periods", role: "group", "aria-label": "Period" },
          ...PERIODS.map(([p, label]) => el("button", {
            type: "button", class: "totr-stk-period" + (p === period ? " totr-stk-period--on" : ""), "aria-pressed": p === period ? "true" : "false",
            onclick: () => { period = p; render(); loadStats(false); },
          }, label))));
      const body = el("div", { class: "totr-body" });
      if (!prefs().tornKey) {
        body.append(keyEntry(() => { data = null; loadPortfolio(true); loadStats(true); }));
      } else if (data && data.error && data.error !== "nokey") {
        body.append(el("div", { class: "totr-error" }, data.error));
      } else if (!data) {
        body.append(el("div", { class: "totr-muted" }, "Reading your stocks…"));
      } else {
        body.append(el("div", { class: "totr-stk-tiles" }, ...tradingTiles(), ...freeTiles()));
        const h = holdingsTable();
        if (h) body.append(h);
        const t = tradesTable();
        if (t) body.append(t);
        const r = stats.get(period) && stats.get(period).res;
        if (r && r.logConnected) {
          const ago = r.lastSyncAt ? Math.max(0, Math.round((Date.now() - Date.parse(r.lastSyncAt)) / 60_000)) : null;
          body.append(el("div", { class: "totr-muted" }, `Sales sync from your Torn log every 15 minutes${ago == null ? "" : ` · last read ${ago} min ago`}.`));
          const problem = r.stockError || r.lastError;
          if (problem) body.append(el("div", { class: "totr-error" }, `Last stock sync problem: ${problem}`));
        }
      }
      panel.replaceChildren(head, body);
    }

    function onRoute() {
      passTexts = null; // Torn redraws between passes: re-read its text each time, once
      const names = nameElements();
      ensurePanel(names);
      loadPortfolio(false);
      loadStats(false);
      if (!data || !data.user) return;
      loadDayChanges();
      decorateRows(names);
      decorateLots();
      decorateSellBoxes(names);
    }

    return { onRoute };
  })();

  // --- WO-66: deal alerts on every page ----------------------------------------------------
  // The Overseer eye joins Torn's Information icons (sidebar) with a green count of new deals;
  // a round "$" button shows the same count when there are new deals (phones, where the sidebar
  // is tucked away), stacked above Chain Watch's TO button if that is installed. Either opens a
  // panel: Deals (bazaars from the server, the item market read here with your own key) and your
  // Buy list. A non-subscriber gets the eye only, opening a locked panel — nothing else starts.
  // Deals and the subscription answer are cached in page storage (not secret) so a page load
  // never re-asks the server inside DEALS_POLL_MS. VERIFY the sidebar selector on live Torn.
  const EYE_SRC = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAAJ4klEQVR42s1Ye3BU5RX/nfPdzW6yeZBks3s3kBAJ4gORBqiMVgdf7VgfzMCI2BnFqpWOFPpHZQYZ7GhrtU6tdjqUDlNHaIcZdRRrdAQVqBBNRTEdEkQoJOGVQEgCITHZZO/uPd/pH7tEpFgeYvXM3Llzd7693+/+zuv3HeD823QADr5FxgACjwIcBWJR8O4QUKkATQYCWbD0TQAzfNLuI4B7ZlKuApg7vCh7zcrczhrouXwZM2AJgGSepwK4sRI86UYKXRMDlz6ng8cqYba2wt/VB30PwEYA3QzAZoDK18aa+ZyYe76DwIdLKN++yaW6l6OqPFJ/RmGZT2Hdz642cpmuomK9k3I7CkF/AFDJAB7NhMV5d7vJvnHqpWTql1ORHjRxVS73j1HUO0rRlFLcX0BhuZ/y/MPspvpN3FOKp5TKtY4jehUFuwE8gK8BpAlk7nPvRV6yi2KqHE99xm46wa4oxcUjV3o5LndTnsylsCiVS9rEZYji4pPr7+Wo18OuPkcjNApaSucRpMnWjMVzkadKI2WIYuk0xaxSXOo5Ig85hXKlkyujyJEAIPnMcpkTlLudsLxCxdLJMelnVzyK+krl3tNUqACW8+fJ89UyFcBPHqR8/QeXptIU85XispPK5A7OswZkM7EPC0By8/IkmwRy/PdJHJQNVCJK5fImFcsaLk3+jYuVgYUnxPRZZzEzYC0w4S7K3bIKxYGjEHxGlraqjwd5gLokDQB6w7Rp+OHNt9CY6jHa3NKCCRMuR/PuXfT2W2/phg0bkLaWgmz0p5oLj4AHOKyTLekC7dc/aWKqAbZKxt32jKl7FGAFaDR43SGKqk9uSikuz1ChwGRYG+m6snbtWlFVUVVJpVKy49Mdx5+t53l2xYoVMmH8+AybDLuIwrLHuHKUY143xbQazjsnxONZl5Prf00F2kax9BGKSTOVicuOBWCvv+46Wbhwofi+L57nSSKREFW1x8ENDQ1JYmDAfvDBB7J582aZVFMjAGyEjeymMhlkV5Rc/wkqsACuMp93pdPb8cAtA63aT1FVdr0Eu3KHycTXxMsmSCKRsF1dXXbLli3DjG3btk1qa2uloaHBJgYS0nagTerr6yWRSMjKFSvELYtaENkfc55ViotSzPs3RTQCWo6zSBjKriqciWCbUlwPmJi/3kQkwGyZSN54/XVRVRkcHLRtBw7IJ59sk9tuvVUCgYAAsMuWLRNVlZ6eHjnc2SleMim+78sjS5YIAFviBGQ3R6WXXd+juN5Mwd0AguYMuxtrhurv/goF9hC7stNEZbEpFAD2ismTZe/evdLQ0CCqKp2dnVJdXT2cuTU1NcOMNjc3S1dXl6TTaVFV2dbUJKFgUAiQNVwiO0xMmk3ULqH8NIBLs/vyyUrkVAxaABVpBvVA5GJr0JJtnxMvn4iqqiqMu3AcrLVYunQpWltbEQqFwMxoaWnB6tWrsXXrVsyePRvbt28nx3HQcagDF4wZg6qKSiiAnSS4xDLCSjIyU2pHOZl9v8DgybqNFLAGuGssOY/7gF2tSV4KQR0yJeWSy8ZnPsIxyszU2NiozKx+Ok1qLfr7+2nWrFlKRKqq8LyUtrW14fDhw5gYmUhFxSMUAJZjCP+Eh1FqSAm2AmZZm8piBV6lDEg9FYNKAOUA7/Wp1o6HQ1dxSGdTGNXZyMz+QVUVBw8eRCgUgrWWiBkKgIhgjIFhRn44jLKyCI4d68WkmklQVQz092dVbQhPUSF+gTydiAANAatLgA9PBPelLk4DB7ohrw2ppWkURJVxUAUHBODT7Z8inU7j/fffR3d3t86bNw+O4yCdTsNxHDCzAoAvgnvvvQ+jK0ejanQlGcdg//79uv/AAQKA76uDccqoIoePwNIRlRc/A9rPNEkoCIyZj7xEmsutb8r9P5giAWCrq6qkpaVVGhsbRVVte3u7LFiwQCoqKk5scXLPnDkyODgo7W1tx2ukPPP00wLAxpyAdFBUjlLUP8auzqFQJ4BSzYA7vXjILjRTEPiwh13bx276X1wmBWwsAHnqyd/KQP+AiIg0NTbJCy+8IJs3b5aVK1fKww8/LB9//PFwd2ltbZX2tnbp7u6WUfG4BcHO43xRiksrR72DFLVjwbU4S+HgZPP9obe5RFOcaXOPUYGASUYUFMimTZskmUxKbW2t1G2qk4GBgeHysmfPHhER6yWT1vd9eemll+TKK6YKABnDjvRSTLopKsLx9PNUpABmmFMn7ZcX6yyL0dsQ7OpnV9ZScfo1LpE4OwJAxlZVyaJFi2T9+vXS29ub6cWeJzt37JTdu3bJvn37pKmpSY4cPSp33H57xvWG7GLOl79ysTzPxanDHNOp5DQCyDlj957iUDTvWSrSahgvRCQzKSQXc6ZjhEO5MnPGDNn47ruiqjI0NCR1dXWiqvLss8/Kk088IRdVjxUA4hgjv6MiuZlCUkFG0lyeehwFCuAHp5Nc/7MnK0AXw3l9BY3QKZTj7eEy6aCo3Mih4YQIh8P2hmuvlRnTp8ukmhq55aabpNx1h/XgJSZo11GJKI2UP3KRbONIsp5KNQD83nxF0Xrc1UWV4IZ6jugAx1IdHJUuduUxUyijTY7QCdl74lXoOPKIKZTejHKRXoqJcrm3ioo1Bn51FmBOdxw9E5+zAawAI++kUP1vuKhqLXn+JAR4BBh9alGkQAMLmkjwvAxgIRdgihq8gRTmIxfjLaMPFkVgaYUNTEfPuh3qT1cgRcOF4/wcN6fMpNBAF0X9for6hzgmDSYmSXZFTVw6OCYVMNJDUVGKyz6OSgNHJM0xSVMsNUCuXo2c7QCKzlT/namKFQEcB2j4uyZ/vp5SJp+MHYJiow7hEFn0qEVCM4IiCSAFi5FKCBPjKGAdMjwffX31SM12gD7JuNbifNq0bH2sglm1iSPqczzVzFEZzDK2nkokBpaPuFQ8iomQK+0mJsrlqb/wCAXwI+cs691ZnQPqMkzyPsiCP9uB1u3wnSTUMjEGmHDEMCwBCSIkidBPwA4V/x31Aott31IGXvxeBpz/tQ6NsvEzbSrnyHtOWXqQ436nicsajsg4cmSfiWUZjKXe5lItBm0BEDyXARKfA0C5OuPqug4rT+VZdXJVbYkC5WAIgGMggFgZzOs12X8MOscBvFcy2ar4Pxhpho2ca5Hz0SC5qlye2sgRuZQcaWNXEmY47u4/HxOEcxpcZnec8EvKH1QqT39EEb8GjvSaeGqviesF4Ncom1zfyGh1GuAYACHgoc0c0VaOehPhpJXLZT6FuwGMynYixjdk9HI28G+inHcbKaK3IJhcQyUK4D4+VxFwvl2dBXLhHMrtnUG5eg0F1gHAy98CcF8YbjrgBUFQEsBF+Jawd7LwyAdwO537/Pu/7D9oxDmtTksOnAAAAABJRU5ErkJggg==";
  const ALERTS_STORE = "totr_alerts_v1";

  modules.alerts = (() => {
    let state = null;
    let open = false;
    let tab = "deals";
    let busy = false;

    function load() {
      if (state) return state;
      try { state = JSON.parse(localStorage.getItem(ALERTS_STORE) || "null"); } catch { state = null; }
      if (!state || typeof state !== "object") state = {};
      state.seen = Array.isArray(state.seen) ? state.seen.slice(-300) : [];
      state.market = state.market && typeof state.market === "object" ? state.market : {};
      return state;
    }
    function save() {
      try { localStorage.setItem(ALERTS_STORE, JSON.stringify(state)); } catch { /* storage off: just re-asks */ }
    }
    /** 0.8.37: drop this tab's copy so the next load() reads what another tab saved. */
    function reload() {
      let raw = null;
      try { raw = localStorage.getItem(ALERTS_STORE); } catch { raw = null; }
      if (raw) state = null; // storage off or empty: keep what this tab has in memory
      return load();
    }

    function allDeals() {
      const s = load();
      return mergeDeals(s.deals, liveMarketDeals(s.market, Date.now()), s.watched);
    }
    /** 0.8.13: only deals that clear the player's minimum discount — the counts and the list. */
    function dealSplit() { return splitDealsByMin(allDeals(), prefs().dealMin); }
    function deals() { return dealSplit().shown; }
    function setDealMin(value) {
      gmSet(STORE.dealMin, dealMinOf(value));
      render();
    }
    function unseen() { return unseenDeals(deals(), load().seen); }

    async function poll(force) {
      if (busy || !hasKey()) return;
      if (typeof document !== "undefined" && document.hidden && !force) return;
      // 0.8.37: go by the copy all tabs share, not this tab's memory — and show what another tab
      // already fetched instead of asking again.
      const before = load().at || 0;
      const s = reload();
      const now = Date.now();
      if (!dealsPollDue(s, now, force, LOCKED_RECHECK_MS)) {
        if ((s.at || 0) !== before) render();
        return;
      }
      busy = true;
      s.claimAt = now; // tell the other tabs this one is asking
      save();
      if (open) render(); // the header's ↻ spins while we ask
      try {
        const res = await callTrader("deals");
        s.locked = false;
        s.watched = Array.isArray(res && res.watched) ? res.watched : [];
        s.deals = Array.isArray(res && res.deals) ? res.deals : [];
        s.checkedAt = (res && res.checkedAt) || new Date(now).toISOString();
        s.checked = res && Number.isFinite(res.checked) ? res.checked : null;
        s.error = null;
        // Item market, with the player's own key: a few watched items per poll, in rotation.
        const key = prefs().tornKey;
        if (key) {
          const pick = pickMarketChecks(s.watched, Math.floor(now / DEALS_POLL_MS), MARKET_CHECKS_PER_POLL, s.market);
          for (const item of pick) {
            try {
              const r = await requestJson(`https://api.torn.com/v2/market/${item.itemId}/itemmarket?offset=0&comment=overseer&key=${encodeURIComponent(key)}`);
              const env = (r && r.itemmarket) || r;
              if (r && r.error) break; // key problem or rate limit: stop for this poll
              s.market[item.itemId] = { at: now, deal: itemMarketDealFor(item, env && env.listings) };
              rememberImLow(item.itemId, env && env.listings); // 0.8.40: shared with the buy-page chips
            } catch { break; }
          }
          // Forget items that left the list.
          const ids = new Set(s.watched.map((w) => String(w.itemId)));
          for (const id of Object.keys(s.market)) if (!ids.has(id)) delete s.market[id];
        }
      } catch (err) {
        if (err && err.status === 402) { s.locked = true; s.deals = []; s.watched = []; s.market = {}; }
        else s.error = String((err && err.message) || err).replace(/key=[^&\s)]+/gi, "key=…");
      } finally {
        s.at = now;
        s.claimAt = 0;
        busy = false;
        save();
        render();
      }
    }

    // ---- sidebar eye (VERIFY: Torn's status icon list in the left sidebar) ----------------
    // 0.8.1: the class guess missed on live Torn (2026-11-07), so the eye never showed. Try the
    // known class shapes first, then fall back to the sidebar block headed "Information" and
    // its first list of icons. Remembered while it stays on the page.
    let iconListCache = null;
    function iconList() {
      if (iconListCache && iconListCache.isConnected) return iconListCache;
      iconListCache = document.querySelector("ul[class*='status-icons'], ul[class*='statusIcons'], ul[class*='status_icons']")
        || iconListUnderHeading();
      return iconListCache;
    }
    function iconListUnderHeading() {
      const root = document.getElementById("sidebarroot") || document.getElementById("sidebar") || document.body;
      if (!root) return null;
      for (const h of root.querySelectorAll("h2, h3, h4, h5, div, span, p")) {
        if (h.children.length || h.textContent.trim() !== "Information") continue;
        let box = h.parentElement;
        for (let i = 0; i < 4 && box; i++, box = box.parentElement) {
          const ul = [...box.querySelectorAll("ul")].find((u) => u.id !== "totr-eye" && u.children.length >= 3
            && [...u.children].every((li) => li.tagName === "LI") && u.querySelector("li a, li svg, li img, li [class*='icon']"));
          if (ul) return ul;
        }
      }
      return null;
    }
    function ensureEye(count, locked) {
      const list = iconList();
      if (!list) return;
      let li = document.getElementById("totr-eye");
      if (!li || !li.isConnected) {
        li = el("li", { id: "totr-eye", "data-totr-ui": "1", style: "position:relative" },
          el("button", { type: "button", class: "totr-eye", onclick: () => toggle(true) },
            el("img", { src: EYE_SRC, alt: "" })));
        list.append(li);
      }
      const btn = li.querySelector("button");
      const label = locked ? "Torn Overseer: Trading is locked" : count > 0 ? `Torn Overseer: ${count} new deal${count === 1 ? "" : "s"} under your price` : "Torn Overseer: no new deals";
      btn.setAttribute("aria-label", label);
      btn.title = label;
      const badge = btn.querySelector(".totr-badge");
      if (count > 0) {
        if (badge) badge.textContent = String(count);
        else btn.append(el("span", { class: "totr-badge" }, String(count)));
      } else badge?.remove();
    }

    // ---- floating "$" button: only while there is something new --------------------------
    /** 0.8.39: the eye's box when it is really on screen (a hidden sidebar has no box). */
    function eyeBox() {
      const eye = document.getElementById("totr-eye");
      if (!eye || !eye.isConnected || typeof eye.getBoundingClientRect !== "function") return null;
      const r = eye.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? r : null;
    }
    function ensureFab(count) {
      let fab = document.getElementById("totr-fab");
      // 0.8.39: with the eye on screen the "$" only repeated it (and floated in the page margin
      // since Chain Watch's launcher moved into the sidebar). It stays for phone layouts.
      if (count <= 0 || eyeBox()) { fab?.remove(); return; }
      if (!fab) {
        fab = el("button", { id: "totr-fab", type: "button", class: "totr-fab", "data-totr-ui": "1", onclick: () => toggle(true) }, "$");
        document.body.append(fab);
      }
      // Stack above Chain Watch's TO launcher when it is on screen.
      const to = document.getElementById("tocw-launcher");
      if (to && to.style.display !== "none") {
        const r = to.getBoundingClientRect();
        fab.style.left = `${Math.round(r.left)}px`;
        fab.style.bottom = `${Math.round(window.innerHeight - r.top + 10)}px`;
      } else {
        fab.style.left = "";
        fab.style.bottom = "";
      }
      fab.setAttribute("aria-label", `Overseer Trading: ${count} new deal${count === 1 ? "" : "s"}`);
      let badge = fab.querySelector(".totr-badge");
      if (!badge) { badge = el("span", { class: "totr-badge" }); fab.append(badge); }
      badge.textContent = String(count);
    }

    // ---- the panel ------------------------------------------------------------------------
    /** The header's ↻: re-ask the server and the item market now, whatever the poll timer says. */
    function refresh() {
      if (busy) return;
      return poll(true);
    }

    function toggle(want) {
      open = want == null ? !open : want;
      if (open) {
        const s = load();
        // Opening marks what is listed as seen: the counts clear.
        s.seen = [...new Set([...(s.seen || []), ...deals().map(dealKey)])].slice(-300);
        save();
        poll(false);
      }
      render();
    }

    function dealCard(d) {
      // 0.8.19: a deal from Overseer's market scan has no seller yet — open the item's page,
      // where the bazaar strip lists the cheapest bazaars.
      const href = d.source === "market" || (d.fromScan && !d.sellerId)
        ? `https://www.torn.com/page.php?sid=ItemMarket#/market/view=search&itemID=${d.itemId}`
        : d.sellerId ? `https://www.torn.com/bazaar.php?userId=${d.sellerId}&totr=${d.itemId}-${d.price}#/` : null;
      const where = d.source === "market" ? "Item market"
        : d.fromScan ? `Bazaar · market scan${d.seenAt ? " " + minutesAgo(d.seenAt, Date.now()) : ""}`
        : `Bazaar${d.sellerName ? " · " + d.sellerName : ""}`;
      return el("div", { class: "totr-deal-card" },
        el("div", { class: "totr-deal-main" },
          el("div", null, el("b", null, d.name || `Item ${d.itemId}`), el("span", { class: "totr-deal-pct" }, dealBadge(d.underPct))),
          el("div", null, el("b", null, fmtMoney(d.price)), el("span", { class: "totr-muted" }, d.fromScan && !d.qtyUnder ? ` · ${where}` : ` · ×${d.qtyUnder || 1} · ${where}`)),
          el("div", { class: "totr-muted" }, `Your price ${fmtMoney(d.buyPrice)}`)),
        href ? el("a", { class: "totr-deal-open", href }, "Open") : null);
    }

    function lockedBody() {
      return [
        el("div", null, el("b", null, "Buy cheaper and sell smarter, right on Torn's pages.")),
        el("ul", { class: "totr-lock-list" },
          el("li", null, el("b", null, "Deal alerts"), " when items on your buy list drop under your price"),
          el("li", null, el("b", null, "A buy list"), " with no Torn Exchange account needed"),
          el("li", null, el("b", null, "One-tap bazaar fill"), " from your sell list"),
          el("li", null, el("b", null, "Real profit per item"), " from your Torn log, after fees"),
          el("li", null, el("b", null, "Price check"), " on any item")),
        el("div", { class: "totr-lock-why" },
          el("b", null, "Why it's separate from your faction: "),
          "Trading is your own money, not your faction's. It follows you if you switch factions, and your faction doesn't pay for one trader."),
        el("a", { class: "totr-deal-open", href: `${SITE_URL}/trading`, target: "_blank", rel: "noopener", style: "justify-content:center" }, "Get Trading on tornoverseer.com"),
      ];
    }

    function renderSheet() {
      let sheet = document.getElementById("totr-sheet");
      if (!open) { sheet?.remove(); return; }
      if (!sheet) {
        sheet = el("section", { id: "totr-sheet", class: "totr-sheet", "data-totr-ui": "1", role: "dialog", "aria-label": "Overseer Trading" });
        document.body.append(sheet);
      }
      const s = load();
      const head = el("div", { class: "totr-sheet-head" },
        el("img", { src: EYE_SRC, alt: "" }),
        el("span", { class: "totr-sheet-title" }, "OVERSEER TRADING"),
        s.locked ? null : el("button", { type: "button", class: "totr-sheet-refresh", "aria-label": busy ? "Checking…" : "Check now", title: busy ? "Checking…" : "Check now", disabled: busy ? "disabled" : null, onclick: () => refresh() }, "↻"),
        el("button", { type: "button", class: "totr-sheet-x", "aria-label": "Close", onclick: () => toggle(false) }, "✕"));
      const body = el("div", { class: "totr-sheet-body" });
      const parts = [head];
      if (s.locked) {
        body.append(...lockedBody());
        parts.push(body);
      } else {
        const { shown: list, hidden } = dealSplit();
        const min = prefs().dealMin;
        parts.push(el("div", { class: "totr-sheet-tabs", role: "tablist" },
          el("button", { type: "button", role: "tab", class: "totr-sheet-tab" + (tab === "deals" ? " totr-sheet-tab--on" : ""), onclick: () => { tab = "deals"; render(); } }, `Deals · ${list.length}`),
          el("button", { type: "button", role: "tab", class: "totr-sheet-tab" + (tab === "list" ? " totr-sheet-tab--on" : ""), onclick: () => { tab = "list"; render(); } }, `Buy list · ${(s.watched || []).length}`)));
        if (tab === "deals") {
          if (s.error) body.append(el("div", { class: "totr-error" }, s.error));
          if (!(s.watched || []).length) {
            body.append(el("div", { class: "totr-muted" }, "Your buy list is empty. Add the items you buy and the prices you'll pay, and deals show up here."),
              el("a", { class: "totr-link", href: `${SITE_URL}/trading/buy-list`, target: "_blank", rel: "noopener" }, "Set up your buy list"));
          } else {
            body.append(el("div", { class: "totr-min" },
              el("span", { class: "totr-muted" }, "Only show deals at least this far under your price"),
              el("div", { class: "totr-min-row", role: "group", "aria-label": "Minimum discount" },
                ...DEAL_MIN_OPTIONS.map((v) => el("button", {
                  type: "button",
                  class: "totr-min-btn" + (v === min ? " totr-min-btn--on" : ""),
                  "aria-pressed": v === min ? "true" : "false",
                  onclick: () => setDealMin(v),
                }, v === 0 ? "Any" : `${v}%`)))));
            const showAll = el("a", { class: "totr-link", href: "#", onclick: (e) => { e.preventDefault(); setDealMin(0); } }, hidden.length === 1 ? "Show" : "Show them");
            if (!list.length) {
              body.append(el("div", { class: "totr-min-empty" },
                el("b", null, min > 0 ? `No deals ${min}% or more under your price` : "Nothing under your prices right now."),
                hidden.length ? el("span", { class: "totr-muted" }, `${hidden.length} smaller deal${hidden.length === 1 ? " is" : "s are"} hidden by your filter.`) : null,
                hidden.length ? showAll : null));
            } else {
              body.append(...list.map(dealCard));
              if (hidden.length) {
                body.append(el("div", { class: "totr-min-hidden" },
                  el("span", null, `${hidden.length} smaller deal${hidden.length === 1 ? "" : "s"} hidden (under ${min}%)`), showAll));
              }
            }
          }
        } else {
          for (const w of s.watched || []) {
            body.append(el("div", { class: "totr-deal-card" },
              el("div", { class: "totr-deal-main" }, el("b", null, w.name || `Item ${w.itemId}`)),
              el("b", null, fmtMoney(w.buyPrice))));
          }
          body.append(el("div", { class: "totr-muted" }, "Weapons and armor aren't on the buy list yet."));
        }
        parts.push(body);
        parts.push(el("div", { class: "totr-sheet-foot" },
          el("span", null, `${s.checkedAt ? "Checked " + minutesAgo(s.checkedAt, Date.now()) : "Checking…"} · ${(s.watched || []).length} watched${Number.isFinite(s.checked) ? ` · ${s.checked} read live` : ""}`),
          el("a", { href: `${SITE_URL}/trading/buy-list`, target: "_blank", rel: "noopener" }, "Edit buy list")));
      }
      sheet.replaceChildren(...parts);
      // 0.8.39: beside the eye on desktop; the stylesheet's spot otherwise.
      const spot = sheetSpot(eyeBox(), window.innerWidth, window.innerHeight, 360);
      sheet.style.left = spot ? `${spot.left}px` : "";
      sheet.style.top = spot ? `${spot.top}px` : "";
      sheet.style.right = spot ? "auto" : "";
      sheet.style.maxHeight = spot ? `${spot.maxHeight}px` : "";
    }

    function render() {
      if (!IS_BROWSER || !hasKey()) return;
      const s = load();
      const count = s.locked ? 0 : unseen().length;
      ensureEye(count, Boolean(s.locked));
      ensureFab(count);
      renderSheet();
    }

    let started = false;
    /** Torn redraws the sidebar: put the eye back (cheap — an id lookup first). */
    function tick() {
      if (!started) { start(); return; }
      if (!document.getElementById("totr-eye") || (unseen().length > 0 && !eyeBox() && !document.getElementById("totr-fab"))) render();
    }
    function start() {
      if (started || !hasKey()) return;
      started = true;
      render();
      poll(false);
      setInterval(() => poll(false), 60_000);
      // 0.8.2: the sidebar loads after the script and is redrawn by Torn; the page watcher's
      // debounce never settles on pages whose timers tick every second, so the eye was not put
      // back after a refresh. A 2-second check (an id lookup) keeps it in place.
      setInterval(() => { if (!document.hidden) tick(); }, 2_000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(false); });
    }
    return {
      start,
      tick,
      /** The item market page's buy price for one item, for the price line. */
      buyPriceFor(itemId) {
        const w = (load().watched || []).find((x) => x.itemId === itemId);
        return w ? w.buyPrice : null;
      },
    };
  })();

  // ---------------------------------------------------------------------------------------
  // Company stock (0.8.21, WO-99): a "Balanced order" button beside Torn's PLACE ORDER that
  // fills every Quantity box with the balanced order (balanceStock). It only fills the boxes:
  // the director checks them and presses PLACE ORDER. Torn's stock page doesn't show company
  // funds, so here the order is balanced by storage only; Overseer's Company → Stock tab
  // checks the funds.
  // ---------------------------------------------------------------------------------------

  modules.companyStock = (() => {
    let watching = false;
    const num = (t) => { const n = Number(String(t == null ? "" : t).replace(/[^0-9.]/g, "")); return Number.isFinite(n) ? n : 0; };
    const lastNum = (node) => (node ? num(String(node.textContent || "").split(":").pop()) : 0);
    function rows() {
      return [...document.querySelectorAll(".stock-list-wrap ul.stock-list > li")]
        .filter((li) => !li.classList.contains("total"))
        .map((li) => ({
          stock: lastNum(li.querySelector(".stock")),
          daily: lastNum(li.querySelector(".sold-daily")),
          cost: lastNum(li.querySelector(".cost")),
          input: li.querySelector(".quantity input"),
        }))
        .filter((r) => r.input);
    }
    function fill(status) {
      const maxEl = document.querySelector(".storage-capacity .max");
      const curEl = document.querySelector(".storage-capacity .current");
      if (!maxEl || !curEl) { status.textContent = "Couldn't read Storage capacity on this page."; return; }
      const free = num(maxEl.textContent) - num(curEl.getAttribute("data-initial") || curEl.textContent);
      const list = rows();
      if (!list.length) { status.textContent = "Couldn't find the stock rows on this page."; return; }
      const plan = balanceStock(list, free, null);
      list.forEach((r, i) => {
        if (plan.qty[i] > 0) setNativeValue(r.input, plan.qty[i]);
        else if (r.input.value) clearNativeValue(r.input);
      });
      status.textContent = plan.units
        ? `Balanced: ${plan.units.toLocaleString("en-US")} units${plan.cost ? ` · ${fmtMoney(plan.cost)}` : ""} · every product lasts ${plan.days.toFixed(1)} days. Company funds aren't checked here (Overseer's Company → Stock tab does). Check, then press PLACE ORDER.`
        : "Nothing to order: the storage is full.";
    }
    function place() {
      if (location.pathname !== "/companies.php" || document.getElementById("totr-balance")) return;
      const clear = document.querySelector(".stock-list-wrap .clear-all") || document.querySelector(".clear-all");
      if (!clear || !document.querySelector(".stock-list-wrap")) return;
      const status = el("span", { class: "totr-muted", "data-totr-ui": "1", style: "display:inline-block;margin-left:10px;font:12px system-ui,sans-serif;max-width:520px;vertical-align:middle" });
      const btn = el("button", {
        id: "totr-balance", type: "button", class: "totr-mini", "data-totr-ui": "1",
        title: "Fill every Quantity box so all products last the same number of days, as far as your free storage allows. You press PLACE ORDER.",
        onclick: (e) => { e.preventDefault(); fill(status); },
      }, "Balanced order");
      clear.insertAdjacentElement("afterend", btn);
      btn.insertAdjacentElement("afterend", status);
    }
    /** The stock tab loads after the page (and on tab switches), so look every 1.5s while here. */
    function scan() {
      if (location.pathname !== "/companies.php") return;
      place();
      if (watching) return;
      watching = true;
      setInterval(() => { if (!document.hidden) place(); }, 1500);
    }
    return { scan };
  })();

  // ---------------------------------------------------------------------------------------
  // Boot: route, then re-route on SPA navigation (debounced; ignores our own mutations)
  // ---------------------------------------------------------------------------------------

  function boot() {
    injectCss();
    let timer = null;
    const run = () => {
      // 0.8.0: the script now loads on every Torn page for the deal alerts. The trading
      // modules and Price check still run only on the pages they always ran on.
      try { modules.alerts.tick(); } catch (err) { console.warn("[Overseer Trading]", err); }
      // 0.8.21 (WO-99): the Balanced order button on the company stock page.
      if (location.pathname === "/companies.php") {
        try { modules.companyStock.scan(); } catch (err) { console.warn("[Overseer Trading]", err); }
      }
      if (!isTradingPage(location)) return;
      const name = routeFor(location);
      if (name && modules[name]) {
        try { modules[name].onRoute(); } catch (err) { console.warn("[Overseer Trading]", err); }
      }
      // Price check rides along on the trading pages (incl. the Items page).
      try { modules.priceCheck.scan(); } catch (err) { console.warn("[Overseer Trading]", err); }
    };
    rerunPage = run;
    registerMenu();
    // 0.8.37: at most PASS_MAX_WAIT_MS after the first change still waiting (passDelay).
    const PASS_MAX_WAIT_MS = 1000;
    let firstChangeAt = 0;
    const schedule = () => {
      const now = Date.now();
      if (!firstChangeAt) firstChangeAt = now;
      clearTimeout(timer);
      timer = setTimeout(() => { firstChangeAt = 0; run(); }, passDelay(now, firstChangeAt, isTradingPage(location) ? 150 : 1000, PASS_MAX_WAIT_MS));
    };
    window.addEventListener("hashchange", schedule);
    // 0.8.38: with localStorage.totr_debug = "1" the console says, every 30 s, how many batches
    // of page changes woke a pass and how many were ignored (ours, sidebar, chat, header).
    const watchStats = { woke: 0, ignored: 0 };
    let debugOn = false;
    try { debugOn = localStorage.getItem("totr_debug") === "1"; } catch { debugOn = false; }
    if (debugOn && isTradingPage(location)) {
      setInterval(() => { console.info(`[Overseer Trading] page watcher, last 30 s: ${watchStats.woke} woke a pass, ${watchStats.ignored} ignored`); watchStats.woke = 0; watchStats.ignored = 0; }, 30_000);
    }
    // 0.8.17 (WO-94 #16): the page-wide watcher only on the trading pages. Elsewhere the
    // script is only there for the deal alerts, whose eye already has its own 2-second check
    // (alerts.start), so watching every node on every Torn page bought nothing but work —
    // on pages whose timers tick every second it re-ran the router about once a second.
    if (isTradingPage(location)) {
      new MutationObserver((records) => {
        if (!passWorthy(records)) { watchStats.ignored += 1; return; }
        watchStats.woke += 1;
        schedule();
      }).observe(document.body, { childList: true, subtree: true });
    }
    run();
  }

  if (!IS_BROWSER) {
    if (typeof module === "object" && module && module.exports) {
      module.exports = { parseTradeUser, tradeTargetFor, TRADE_TARGET_MS, isAddItemsStep, pickForRow, tradeFillQty, mvName, pctMvLabel, undersellAdvice, traderProfileUrl, QUOTE_CACHE_MS, lowCachePut, lowCacheGet, sheetSpot, changeKind, passWorthy, WATCH_NOISE, dealsPollDue, DEALS_CLAIM_MS, passDelay, marketPctDeal, stripPctLook, isTimeoutError, withRegion, RETRY_READS, sellCachePut, sellCacheGet, canFillFrom, SELL_CACHE_FILL_MS, keyStatusLabel, usesOf, keepsOne, keepQty, reserveQty, matchesUse, keepOffIds, toggleKeepOff, priceMatches, ITEM_USES, stripCards, stripCountLabel, stripMinHeight, STRIP_SHOW, isTradingPage, dealKey, unseenDeals, dealMinOf, splitDealsByMin, dealBadge, itemMarketDealFor, mergeDeals, pickMarketChecks, minutesAgo, priceLineIndex, liveMarketDeals, prefs, saveSessionToken, keyTag, vsCheapest, targetsAge, parseStock, maxAffordable, tradeSignature, routeFor, parseTradeHash, parseItemLine, parseItemNode, rarityFromClasses, pendingMoneyFor, fillMoneyBlocked, parseMoney, fmtMoney, clampPct, driftPct, manageVerdict, MANAGE_OFF_PCT, fixPrice, REPRICE_DEFAULTS, repriceRulesOf, repriceVerdict, waitGate, FLAG_WAIT_MS, moneyGuard, compareVersions, stockSnapshotItems, snapshotDue, settleOnce, addFillEvent, tradeFillEvents, FILL_EVENT_CAP, netAfterFee, flipAtMarket, traderOver, notSellingLine, sellModeOf, showsMarketPct, resaleFor, resaleCapFor, resaleLabel, resaleVerdict, realisticResale, belowCost, itemMarketLowFrom, verdictIsGreen, bazaarWorth, prefillQty, freeLabel, balanceStock, isMaxLabel, stockSaleFee, stockPayout, stockLotNet, stockBreakeven, perkSharesFor, stockVerdict, perkWarning, sellPreview, portfolioSummary };
    }
  } else if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
