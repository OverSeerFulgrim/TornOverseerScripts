// Trading script 0.9.12 (WO-230) — Torn's "too many requests" (error 5) pauses this script's
// Torn reads for a minute, using the pause it shares with the Overseer Script (Chain Watch).
// Nothing touches the network.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const tr = require("../Torn-Overseer-Trading-Beta.user.js");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://www.torn.com/" });
global.window = dom.window;
global.document = dom.window.document;
global.localStorage = dom.window.localStorage;

let asked = 0;
let answer = {};
global.GM_xmlhttpRequest = (o) => { asked++; setTimeout(() => o.onload({ status: 200, responseText: JSON.stringify(answer) }), 0); };
const market = "https://api.torn.com/v2/market/1/itemmarket";
test.beforeEach(() => { asked = 0; localStorage.clear(); });

test("one 'too many requests' stops the next Torn reads, not Overseer's", async () => {
  answer = { error: { code: 5, error: "Too many requests" } };
  assert.match((await tr.requestJson(market)).error.error, /waiting a minute/);
  answer = { fine: 1 };
  assert.equal((await tr.requestJson(market)).error.code, 5);
  assert.equal(asked, 1);
  assert.deepEqual(await tr.requestJson("https://tornexchange.com/api/x"), { fine: 1 });
});

test("a pause the other script started is obeyed, and ends", async () => {
  answer = { fine: 1 };
  localStorage.setItem(tr.TORN_PAUSE_KEY, String(Date.now() + 20000));
  assert.equal((await tr.requestJson(market)).error.code, 5);
  localStorage.setItem(tr.TORN_PAUSE_KEY, String(Date.now() - 1));
  assert.deepEqual(await tr.requestJson(market), { fine: 1 });
});

test("any other Torn error is passed on as it is and pauses nothing", async () => {
  answer = { error: { code: 16, error: "Access level" } };
  assert.deepEqual(await tr.requestJson(market), answer);
  assert.equal(localStorage.getItem(tr.TORN_PAUSE_KEY), null);
});
