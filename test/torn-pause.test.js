// WO-230 — "too many requests" from Torn stops BOTH Overseer scripts for a minute, except the
// live chain read, which the drop alarm depends on. Nothing touches the network.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const gm = new Map([["tocw_torn_key", "k".repeat(16)]]);
global.GM_getValue = (k, d) => (gm.has(k) ? gm.get(k) : d);
global.GM_setValue = (k, v) => gm.set(k, v);
const cw = require("../Torn-Overseer-Chain-Watch.user.js");
const tr = require("../Torn-Overseer-Trading-Beta.user.js");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://www.torn.com/" });
global.window = dom.window;
global.document = dom.window.document;
global.localStorage = dom.window.localStorage;

let asked = [];
let answer = { ok: true };
global.GM_xmlhttpRequest = (o) => { asked.push(o.url); setTimeout(() => o.onload({ status: 200, responseText: JSON.stringify(answer), responseHeaders: "" }), 0); };
const LIMIT = { error: { code: 5, error: "Too many requests" } };
const market = "https://api.torn.com/v2/market/1/itemmarket";
test.beforeEach(() => { asked = []; answer = { ok: true }; localStorage.clear(); });

test("a time that is past, junk or further off than one pause is no pause", () => {
  for (const f of [cw.tornPauseLeft, tr.tornPauseLeft]) {
    assert.equal(f(5000, 4000), 1000);
    assert.equal(f(4000, 5000), 0);
    assert.equal(f(null, 5000), 0);
    assert.equal(f("x", 5000), 0);
    assert.equal(f(10 ** 15, 5000), 0);
  }
  assert.equal(cw.TORN_PAUSE_KEY, tr.TORN_PAUSE_KEY);
});

test("Trading is limited: it stops asking, and so does Chain Watch", async () => {
  answer = LIMIT;
  assert.equal((await tr.requestJson(market)).error.code, 5);
  assert.equal(asked.length, 1);
  answer = { ok: true };
  assert.equal((await tr.requestJson(market)).error.code, 5);
  await assert.rejects(cw.tornFetch("/faction/members"), (e) => e.rateLimited === true);
  assert.equal(asked.length, 1, "nothing more was asked of Torn");
});

test("the live chain read still goes through a pause", async () => {
  localStorage.setItem(cw.TORN_PAUSE_KEY, String(Date.now() + 30000));
  assert.deepEqual(await cw.tornFetch("/faction/chain", { duringPause: true }), { ok: true });
  assert.equal(asked.length, 1);
});

test("Chain Watch is limited: Trading waits too, but Overseer's own calls do not", async () => {
  answer = LIMIT;
  await assert.rejects(cw.tornFetch("/user/bars"), (e) => e.rateLimited === true);
  answer = { ok: true };
  assert.equal((await tr.requestJson(market)).error.code, 5);
  assert.deepEqual(await tr.requestJson("https://ijolgywtybadfuvyopeg.supabase.co/functions/v1/trader-script", { method: "POST", body: {} }), { ok: true });
});

test("a second limit during a pause never pushes it back; another error never starts one", async () => {
  const until = String(Date.now() + 10000);
  localStorage.setItem(cw.TORN_PAUSE_KEY, until);
  answer = LIMIT;
  await assert.rejects(cw.tornFetch("/faction/chain", { duringPause: true }));
  assert.equal(localStorage.getItem(cw.TORN_PAUSE_KEY), until);
  localStorage.clear();
  answer = { error: { code: 16, error: "Access level" } };
  await tr.requestJson(market);
  assert.equal(localStorage.getItem(tr.TORN_PAUSE_KEY), null);
});
