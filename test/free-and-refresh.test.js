// Trading script 0.9.10 (WO-141) — free stock shows its profit, and bazaar rows still without a
// cost are asked for again while the page stays open. Run: node --test test/
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const tr = require("../Torn-Overseer-Trading-Beta.user.js");

const MIN = 60000;

test("sellNeedsRefresh asks again only for a loaded answer with no cost, once it is old enough", () => {
  const t0 = 1_000_000_000_000;
  const noCost = { itemId: 1, sellAt: 11252, costEach: null };
  assert.equal(tr.SELL_REFRESH_MS, 5 * MIN);
  assert.equal(tr.sellNeedsRefresh(noCost, t0, t0 + 5 * MIN - 1), false);
  assert.equal(tr.sellNeedsRefresh(noCost, t0, t0 + 5 * MIN + 1), true);
  // A row that already knows what you paid is never asked again.
  assert.equal(tr.sellNeedsRefresh({ ...noCost, costEach: 11253 }, t0, t0 + 60 * MIN), false);
  // Not loaded, nothing on the sell list, or no load time: nothing to refresh here.
  assert.equal(tr.sellNeedsRefresh(undefined, t0, t0 + 60 * MIN), false);
  assert.equal(tr.sellNeedsRefresh(null, t0, t0 + 60 * MIN), false);
  assert.equal(tr.sellNeedsRefresh(noCost, undefined, t0 + 60 * MIN), false);
});

test("freeProfitText: all-free stock shows the whole price as profit, marked free", () => {
  const free = { sellAt: 14998, costEach: null, stock: { freeUnits: 1, paidUnits: 0, unknownUnits: 0, freeWords: ["loot"] } };
  assert.equal(tr.freeProfitText(free), "+$14,998 · free");
});

test("freeProfitText stays out of the way when the stock is not all free or there is no price", () => {
  const base = { sellAt: 5212, costEach: null, stock: { freeUnits: 2, paidUnits: 0, unknownUnits: 0 } };
  assert.equal(tr.freeProfitText({ ...base, costEach: 4000 }), null); // a known cost: the normal profit
  assert.equal(tr.freeProfitText({ ...base, stock: { ...base.stock, paidUnits: 1 } }), null);
  assert.equal(tr.freeProfitText({ ...base, stock: { ...base.stock, unknownUnits: 1 } }), null);
  assert.equal(tr.freeProfitText({ ...base, stock: { freeUnits: 0, paidUnits: 0, unknownUnits: 0 } }), null);
  assert.equal(tr.freeProfitText({ ...base, stock: null }), null);
  assert.equal(tr.freeProfitText({ ...base, sellAt: null }), null);
  assert.equal(tr.freeProfitText({ ...base, sellAt: 0 }), null);
  assert.equal(tr.freeProfitText(null), null);
});

test("costUnknown: only a loaded row with no cost, nothing free and no known gift says cost unknown", () => {
  const none = { sellAt: 146899, costEach: null, stock: null };
  assert.equal(tr.costUnknown(none), true);
  assert.equal(tr.costUnknown({ ...none, stock: { freeUnits: 0, paidUnits: 0, unknownUnits: 0 } }), true);
  assert.equal(tr.costUnknown({ ...none, costEach: 120000 }), false); // a paid price shows instead
  assert.equal(tr.costUnknown({ ...none, stock: { freeUnits: 1, paidUnits: 0, unknownUnits: 0 } }), false); // free
  assert.equal(tr.costUnknown({ ...none, stock: { freeUnits: 0, paidUnits: 0, unknownUnits: 2 } }), false); // gift line shows
  assert.equal(tr.costUnknown(null), false); // not loaded yet
  assert.equal(tr.costUnknown(undefined), false);
});
