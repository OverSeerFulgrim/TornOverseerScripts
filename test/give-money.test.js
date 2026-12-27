// v0.38.0 (WO-230) — Torn's give-money page: more than the member has, the same amount
// twice, and the last payouts. The page below copies the wording of Torn's own form.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

const gm = new Map();
global.GM_getValue = (k, d) => (gm.has(k) ? gm.get(k) : d);
global.GM_setValue = (k, v) => gm.set(k, v);
const cw = require("../Torn-Overseer-Chain-Watch.user.js");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://www.torn.com/factions.php?step=your#/tab=controls&option=give-to-user" });
global.window = dom.window;
global.document = dom.window.document;
global.location = dom.window.location;
global.localStorage = dom.window.localStorage;
global.Event = dom.window.Event;

const NOW = Date.parse("2026-12-26T22:20:00Z");
const base = { mode: "give", balance: 0, amount: 3130030, memberId: 7, payouts: [], presses: [], nowMs: NOW };

function page({ balance = "$12,400,000", amount = "15,000,000", mode = "give" } = {}) {
  document.body.innerHTML = `
    <input type="text" placeholder="search...">
    <div class="cols"><div class="money"><div>There is $8,351,074,983 in the vault.</div>
      <div>Member\`s current balance is ${balance}</div>
      <div><input type="text" id="who" value="Member [7]"></div>
      <div><span>$</span><input type="text" id="amt" value="${amount}"><input type="hidden" value="1"></div>
      <div><input type="radio" name="m" id="give-money" ${mode === "give" ? "checked" : ""}><label for="give-money">Give money</label>
      <input type="radio" name="m" id="add-to-balance-money" ${mode === "add" ? "checked" : ""}><label for="add-to-balance-money">Add to balance</label>
      <button type="button" id="go">GIVE MONEY</button></div></div>
    <div class="points"><div>Give points or change balance</div><input type="text" value=""><input type="text" id="pts" value="">
      <input type="radio" name="p" id="give-points"><label for="give-points">Give points</label>
      <input type="radio" name="p" id="add-to-balance-points"><label for="add-to-balance-points">Add to balance</label></div></div>`;
  cw.giveState.sig = "";
}
const panel = () => document.getElementById("tocw-give");

test("reads Torn's own balance line, below zero too, and never the points one", () => {
  assert.deepEqual(cw.parseGiveBalance("CIPHERSTONE`s current balance is $-3,130,030"), { name: "CIPHERSTONE", balance: -3130030 });
  assert.equal(cw.parseGiveBalance("X's current balance is $12").balance, 12);
  assert.equal(cw.parseGiveBalance("X's current balance is -$12").balance, -12);
  assert.equal(cw.parseGiveBalance("X's current balance is 40 points"), null);
  assert.deepEqual(cw.parseGiveMember("CIPHERSTONE [3655635]"), { name: "CIPHERSTONE", id: 3655635 });
});

test("over the balance: offers what is there, and nothing to fill at zero or below", () => {
  const v = cw.giveVerdict({ ...base, balance: 12400000, amount: 15000000 });
  assert.deepEqual([v.over, v.left, v.fill], [2600000, -2600000, 12400000]);
  assert.equal(cw.giveVerdict({ ...base, balance: -3130030 }).fill, null);
  assert.equal(cw.giveVerdict({ ...base, balance: 3130030 }).over, 0);
});

test("Add to balance, or nothing picked, never warns", () => {
  for (const mode of ["add", null]) {
    const v = cw.giveVerdict({ ...base, mode, balance: -5, presses: [{ id: 7, amount: base.amount, at: NOW - 1000 }] });
    assert.deepEqual([v.over, v.repeat], [0, null]);
  }
});

test("the same amount again: from Overseer's record, else from this browser's own press", () => {
  const at = new Date(NOW - 6 * 60000).toISOString();
  assert.equal(cw.giveVerdict({ ...base, balance: 9e9, payouts: [{ amount: 3130030, at, banker: "B" }] }).repeat.kind, "seen");
  assert.equal(cw.giveVerdict({ ...base, balance: 9e9, payouts: [{ amount: 3130031, at }] }).repeat, null);
  const old = new Date(NOW - 61 * 60000).toISOString();
  assert.equal(cw.giveVerdict({ ...base, balance: 9e9, payouts: [{ amount: 3130030, at: old }] }).repeat, null);
  assert.equal(cw.giveVerdict({ ...base, balance: 9e9, presses: [{ id: 7, amount: 3130030, at: NOW - 20000 }] }).repeat.kind, "pressed");
  assert.equal(cw.giveVerdict({ ...base, balance: 9e9, presses: [{ id: 8, amount: 3130030, at: NOW - 20000 }] }).repeat, null);
});

test("finds the money half and its amount box, not the search box or the points half", () => {
  page();
  const f = cw.findGiveForm(document.body);
  assert.equal(f.input.id, "amt");
  assert.ok(f.box.classList.contains("money"));
  assert.deepEqual([f.member.id, f.balance, f.mode], [7, 12400000, "give"]);
});

test("draws the warning, and Fill types the balance without pressing anything", () => {
  page();
  let pressed = 0;
  document.getElementById("go").addEventListener("click", () => { pressed++; });
  cw.drawGivePanel();
  assert.match(panel().textContent, /\$2,600,000 more than Member has/);
  assert.match(panel().textContent, /Add to balance/);
  document.getElementById("tocw-give-fill").click();
  assert.equal(document.getElementById("amt").value, "12400000");
  assert.match(panel().textContent, /Within balance/);
  assert.equal(pressed, 0);
});

test("already below zero: says so, no fill button; its own text is never read as Torn's", () => {
  page({ balance: "$-3,130,030", amount: "3,130,030" });
  cw.drawGivePanel(); cw.drawGivePanel();
  assert.match(panel().textContent, /nothing left to withdraw, and is already \$3,130,030 over/);
  assert.match(panel().textContent, /−\$6,260,060/);
  assert.equal(document.getElementById("tocw-give-fill"), null);
  assert.equal(document.querySelectorAll("#tocw-give").length, 1);
});

test("names and notes from outside are text, never markup", () => {
  page({ balance: "$9" });
  cw.giveState.memberId = 7; cw.giveState.at = Date.now();
  cw.giveState.data = { canView: true, windowDays: 30, total: 5, payouts: [{ amount: 5, banker: "<img src=x>", note: "<b>x</b>", at: new Date().toISOString(), requested: false }] };
  cw.drawGivePanel();
  assert.equal(panel().querySelector("img, b"), null);
  assert.match(panel().textContent, /no request/);
  cw.giveState.data = null;
});

test("pressing Give Money once makes the same amount a question straight away", async () => {
  page({ balance: "$9,000,000,000", amount: "3,130,030" });
  const realInterval = global.setInterval, realTimeout = global.setTimeout;
  global.setInterval = () => 0; // the page loop is not under test
  global.setTimeout = (fn, ms) => (ms > 1000 ? 0 : realTimeout(fn, ms));
  try {
    cw.startGiveWatch();
    assert.doesNotMatch(panel().textContent, /Already/);
    document.getElementById("go").click();
    await new Promise((r) => realTimeout(r, 20));
    assert.match(panel().textContent, /Already pressed\?/);
  } finally { global.setInterval = realInterval; global.setTimeout = realTimeout; }
});

test("off the give page nothing is drawn", () => {
  page();
  dom.reconfigure({ url: "https://www.torn.com/factions.php?step=your#/tab=info" });
  cw.drawGivePanel();
  assert.equal(panel(), null);
});
