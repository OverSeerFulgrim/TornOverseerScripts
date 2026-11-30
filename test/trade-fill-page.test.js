// Trading script 0.9.9 (WO-134) — Torn's trade "Add items" page, filled from the items picked on
// Overseer's Best trader card. The page is shaped like Fulgrim's screenshot of 2026-11-29: one row
// per item with its picture, name, value and a "Qty" box. jsdom + a fake server; no network.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const windows = [];
test.afterEach(async () => {
  await new Promise((r) => setTimeout(r, 1100));
  while (windows.length) windows.pop().close();
});

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "Torn-Overseer-Trading-Beta.user.js"), "utf8");
const PARTNER = 3671650;
const PICK = { traderId: PARTNER, savedAt: new Date().toISOString(), items: [
  { itemId: 1196, name: "Medical Diaper", qty: 1, priceEach: 1187500 },
  { itemId: 2, name: "Printer", qty: 3, priceEach: 60012 },
  { itemId: 3, name: "Not Here", qty: 1, priceEach: 5 },
] };

// 0.9.9: rows as Torn draws them (captured 2026-11-30): li > thumbnail-wrap · title-wrap ·
// actions-main-wrap > amount-main-wrap > amount > input.clear-all[name=amount][placeholder=Qty].
// The first row's picture carries no item id (match by name), the others do.
const ROW = (id, name, value) => `<li class="clearfix no-mods" data-group="child"><div class="thumbnail-wrap">` +
  (id === 1196 ? `<img src="/images/v2/blank.png">` : `<img src="/images/items/${id}/large.png">`) + `</div>` +
  `<div class="title-wrap relative"><div class="name-wrap"><span class="t-overflow">${name}</span></div></div>` +
  `<div class="actions-main-wrap clearfix"><div class="amount-main-wrap"><div class="used">Unavailable</div>` +
  `<div class="amount"><input class="clear-all" type="text" name="amount" autocomplete="off" placeholder="Qty" value=""></div>` +
  `<div class="price">${value}</div></div></div></li>`;

function page({ url = `https://www.torn.com/trade.php#step=addItems&ID=55`, gmExtra = [], pick = PICK } = {}) {
  const html = "<!doctype html><html><head></head><body><div id='trade-container'>" +
    "<div class='title'>Which items would you like to add to trade?</div><ul class='items-cont all-items'>" +
    ROW(1196, "Medical Diaper", "$1,250,000") + ROW(2, "Printer x3", "$61,000 | 3x = $183,000") + ROW(9, "Lye", "$14,790") +
    "</ul></div></body></html>";
  const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  windows.push(w);
  const gm = new Map([["totr_torn_key", "KEYAAAAAAAAAAAAA"], ["totr_session_token", "sess"], ["totr_seen_ping_at", Date.now()], ...gmExtra]);
  const calls = [];
  w.GM_getValue = (k, d) => (gm.has(k) ? gm.get(k) : d);
  w.GM_setValue = (k, v) => gm.set(k, v);
  w.GM_xmlhttpRequest = (opts) => {
    calls.push(opts.url + (opts.data ? " " + opts.data : ""));
    const body = opts.data && opts.data.includes('"action":"trade_pick"') ? { pick } : {};
    setTimeout(() => opts.onload({ status: 200, responseText: JSON.stringify(body) }), 0);
  };
  w.eval(SOURCE);
  return { w, doc: w.document, calls, gm };
}

const tick = (ms = 100) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if (fn()) return; } catch { /* not yet */ }
    await tick(50);
  }
}
const qty = (doc, i) => doc.querySelectorAll("#trade-container input")[i].value;

test("fills the picked amounts for the partner the trade was started with", async () => {
  const { doc, calls } = page({ gmExtra: [["totr_trade_target", { traderId: PARTNER, at: Date.now() }]] });
  await waitFor(() => doc.getElementById("totr-tradefill") && qty(doc, 0) === "1");
  assert.ok(calls.some((c) => c.includes('"action":"trade_pick"') && c.includes(`"traderId":${PARTNER}`)));
  assert.equal(qty(doc, 0), "1");
  assert.equal(qty(doc, 1), "3");
  assert.equal(qty(doc, 2), "");
  const banner = doc.getElementById("totr-tradefill").textContent;
  assert.match(banner, /Filled 2 items · 4 units/);
  assert.match(banner, /Not found on this page.*Not Here/);
});

test("the partner comes from the trade's own page when the start link was missed", async () => {
  const { doc } = page({ gmExtra: [["totr_trade_partners", { 55: { id: PARTNER, at: Date.now() } }]] });
  await waitFor(() => qty(doc, 0) === "1");
  assert.equal(qty(doc, 1), "3");
});

test("found by the page text even when the step name is unexpected", async () => {
  const { doc } = page({ url: "https://www.torn.com/trade.php#step=something&ID=55", gmExtra: [["totr_trade_target", { traderId: PARTNER, at: Date.now() }]] });
  await waitFor(() => qty(doc, 0) === "1");
  assert.equal(qty(doc, 0), "1");
});

test("says why when it can't fill: no partner, or nothing picked", async () => {
  const a = page();
  await waitFor(() => a.doc.getElementById("totr-tradefill"));
  assert.match(a.doc.getElementById("totr-tradefill").textContent, /Couldn't tell who this trade is with/);
  const b = page({ gmExtra: [["totr_trade_target", { traderId: PARTNER, at: Date.now() }]], pick: null });
  await waitFor(() => /No items picked/.test(b.doc.getElementById("totr-tradefill")?.textContent || ""));
  assert.match(b.doc.getElementById("totr-tradefill").textContent, new RegExp(`No items picked for trader \\[${PARTNER}\\]`));
  assert.equal(qty(b.doc, 0), "");
});

test("Clear amounts empties what it filled and does not fill again", async () => {
  const { doc } = page({ gmExtra: [["totr_trade_target", { traderId: PARTNER, at: Date.now() }]] });
  await waitFor(() => qty(doc, 0) === "1");
  const clear = [...doc.querySelectorAll("#totr-tradefill button")].find((b) => b.textContent === "Clear amounts");
  clear.click();
  await tick(400);
  assert.equal(qty(doc, 0), "");
  assert.equal(qty(doc, 1), "");
  assert.match(doc.getElementById("totr-tradefill").textContent, /Amounts cleared/);
});
