// 0.9.5 (WO-134): the Add items fill's pure helpers. Run: node --test
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const tr = require("../Torn-Overseer-Trading-Beta.user.js");

test("parseTradeUser reads the partner of a trade being started", () => {
  assert.equal(tr.parseTradeUser("#step=start&userID=2145678"), 2145678);
  assert.equal(tr.parseTradeUser("#/step=start&userId=7"), 7);
  assert.equal(tr.parseTradeUser("#step=start"), null);
  assert.equal(tr.parseTradeUser("#step=start&userID=abc"), null);
});

test("tradeTargetFor: fresh for 30 minutes, junk is null", () => {
  const now = 1_800_000_000_000;
  assert.equal(tr.tradeTargetFor({ traderId: 5, at: now - 60_000 }, now), 5);
  assert.equal(tr.tradeTargetFor({ traderId: 5, at: now - tr.TRADE_TARGET_MS - 1 }, now), null);
  assert.equal(tr.tradeTargetFor({ traderId: 5, at: now + 3_600_000 }, now), null);
  assert.equal(tr.tradeTargetFor({ traderId: 0, at: now }, now), null);
  assert.equal(tr.tradeTargetFor(null, now), null);
});

test("isAddItemsStep", () => {
  assert.equal(tr.isAddItemsStep("addItems"), true);
  assert.equal(tr.isAddItemsStep("additems"), true);
  assert.equal(tr.isAddItemsStep("add_items"), true);
  assert.equal(tr.isAddItemsStep("addmoney"), false);
  assert.equal(tr.isAddItemsStep(""), false);
});

test("pickForRow matches by the item image id first, then by name", () => {
  const items = [{ itemId: 206, name: "Xanax", qty: 12 }, { itemId: 180, name: "Bottle of Beer", qty: 200 }];
  assert.equal(tr.pickForRow({ itemId: 206, name: "Something else" }, items).qty, 12);
  assert.equal(tr.pickForRow({ itemId: null, name: "  bottle  of beer " }, items).itemId, 180);
  assert.equal(tr.pickForRow({ itemId: 999, name: "Xanax" }, items).itemId, 206);
  assert.equal(tr.pickForRow({ itemId: null, name: "" }, items), null);
  assert.equal(tr.pickForRow({ itemId: 1, name: "Nope" }, items), null);
  assert.equal(tr.pickForRow({ itemId: 1, name: "x" }, null), null);
});

test("tradeFillQty never types more than Torn says you have", () => {
  assert.equal(tr.tradeFillQty(46, 40), 40);
  assert.equal(tr.tradeFillQty(12, null), 12);
  assert.equal(tr.tradeFillQty(12, 0), 12);
  assert.equal(tr.tradeFillQty(0, 10), 0);
  assert.equal(tr.tradeFillQty("x", 10), 0);
});

test("rememberTradePartner / tradePartnerFor keep 2 hours, newest 30", () => {
  const now = 1_800_000_000_000;
  let map = tr.rememberTradePartner(null, 55, 7, now);
  assert.equal(tr.tradePartnerFor(map, 55, now + 60_000), 7);
  assert.equal(tr.tradePartnerFor(map, 55, now + 3 * 3600_000), null);
  assert.equal(tr.tradePartnerFor(map, 56, now), null);
  for (let i = 0; i < 40; i++) map = tr.rememberTradePartner(map, 100 + i, 1, now + i);
  assert.equal(Object.keys(map).length, 30);
  assert.equal(tr.rememberTradePartner({ 1: { id: "x", at: now } }, 0, 5, now)["1"], undefined);
});
