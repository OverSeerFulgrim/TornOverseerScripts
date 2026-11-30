// Trading script 0.9.7 (WO-134) — the deal alerts (the Overseer eye in Torn's Information
// icons, the "$" button and their panel, WO-66) are REMOVED. On a non-trading page the script
// now only tells the site it is installed: one `hello`, at most every 6 hours. The script runs
// in a jsdom page with GM_xmlhttpRequest answered by a fake server; nothing touches the network.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const windows = [];
test.afterEach(async () => {
  await new Promise((r) => setTimeout(r, 1100)); // let the 1 s debounced re-scan run before closing
  while (windows.length) windows.pop().close();
});

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "Torn-Overseer-Trading-Beta.user.js"), "utf8");

const DEALS = {
  watched: [{ itemId: 206, name: "Xanax", buyPrice: 800000 }, { itemId: 186, name: "Lion Plushie", buyPrice: 56000 }],
  deals: [{ itemId: 206, name: "Xanax", buyPrice: 800000, price: 774000, sellerId: 9, sellerName: "A", qtyUnder: 4, listingsUnder: 1, underPct: 3.3 }],
  checked: 2,
  checkedAt: new Date().toISOString(),
};

function page({ status = 200, body = DEALS, url = "https://www.torn.com/gym.php", gmSeed = null } = {}) {
  const dom = new JSDOM(
    "<!doctype html><html><head></head><body><div id='sidebar'><ul class='status-icons___abc'><li></li><li></li></ul></div></body></html>",
    { url, runScripts: "outside-only", pretendToBeVisual: true },
  );
  const w = dom.window;
  windows.push(w);
  const gm = gmSeed ?? new Map([["totr_torn_key", "KEYAAAAAAAAAAAAA"], ["totr_session_token", "sess"]]);
  const calls = [];
  w.GM_getValue = (k, d) => (gm.has(k) ? gm.get(k) : d);
  w.GM_setValue = (k, v) => gm.set(k, v);
  w.GM_xmlhttpRequest = (opts) => {
    calls.push(opts.url + (opts.data ? " " + opts.data : ""));
    const isTorn = opts.url.startsWith("https://api.torn.com/");
    const cheapest = opts.url.includes("/market/186/") ? 55000 : 900000;
    const payload = isTorn ? { itemmarket: { listings: [{ price: cheapest, amount: 2 }] } } : body;
    setTimeout(() => opts.onload({ status: isTorn ? 200 : status, responseText: JSON.stringify(payload) }), 0);
  };
  w.eval(SOURCE);
  return { w, doc: w.document, calls, gm };
}

const tick = (ms = 150) => new Promise((r) => setTimeout(r, ms));
/** Wait until `fn()` is truthy (polling), at most `ms`. The first page of a run pays jsdom's
 *  cold parse of the whole script, which a fixed 150 ms did not always cover on a busy CI
 *  runner (the publish job's one known flake, 2026-11-30). */
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (fn()) return; } catch { /* not there yet */ }
    await tick(50);
  }
}

test("no eye, no $ button and no deals poll on an ordinary Torn page", async () => {
  const { doc, calls } = page();
  await tick();
  await waitFor(() => calls.some((c) => c.includes('"action":"hello"')));
  await tick(300);
  assert.equal(doc.getElementById("totr-eye"), null);
  assert.equal(doc.getElementById("totr-fab"), null);
  assert.equal(doc.getElementById("totr-sheet"), null);
  assert.ok(!calls.some((c) => c.includes('"action":"deals"')), "the deals action is never asked");
  assert.ok(!calls.some((c) => c.startsWith("https://api.torn.com/v2/market/")), "no item-market reads for alerts");
});

test("the installed ping: one hello with the script version, then quiet for 6 hours", async () => {
  const { calls, gm } = page();
  await waitFor(() => calls.some((c) => c.includes('"action":"hello"')));
  const hellos = calls.filter((c) => c.includes('"action":"hello"'));
  assert.equal(hellos.length, 1);
  assert.match(hellos[0], /"scriptVersion":/);
  assert.ok(Number(gm.get("totr_seen_ping_at")) > 0);
  // A second page load inside the window (same storage) asks nothing.
  const again = page({ gmSeed: gm });
  await tick(400);
  assert.ok(!again.calls.some((c) => c.includes('"action":"hello"')));
});

test("no key, no ping", async () => {
  const { calls } = page({ gmSeed: new Map() });
  await tick(400);
  assert.equal(calls.length, 0);
});
