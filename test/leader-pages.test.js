// v0.39.0 (WO-259): the Command bar and Compose tools. What they draw is tested in
// torn-overseer-v2 (clients/extension); this covers how the script carries them.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const gm = {};
global.GM_getValue = (k, d) => (k in gm ? gm[k] : d);
global.GM_setValue = (k, v) => { gm[k] = v; };
const cw = require("../Torn-Overseer-Chain-Watch.user.js");
const source = fs.readFileSync(path.join(__dirname, "../Torn-Overseer-Chain-Watch.user.js"), "utf8");

function page(url, html = "<body></body>") {
  const dom = new JSDOM(`<!doctype html><html>${html}</html>`, { url, pretendToBeVisual: true });
  global.window = dom.window;
  global.document = dom.window.document;
  global.location = dom.window.location;
  global.localStorage = dom.window.localStorage;
  global.MutationObserver = dom.window.MutationObserver;
  return dom;
}
const TABS = `<body><ul id="tabs">${["Faction", "Info", "Crimes", "Armory", "Controls"].map((t) => `<li>${t}</li>`).join("")}</ul></body>`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const api = (over = {}) => ({
  torn: async () => { throw new Error("not expected"); }, site: async () => { throw new Error("not expected"); },
  canLead: () => true, enabled: () => true, get: () => undefined, set: () => {}, loadCache: () => ({}), saveCache: () => {}, ...over,
});

test("the built block is in place, once, and uses no browser-extension call", () => {
  const open = source.indexOf("// >>> Overseer pages");
  const close = source.indexOf("// <<< Overseer pages");
  assert.ok(open > 0 && close - open > 50_000);
  assert.equal(source.indexOf("// >>> Overseer pages", open + 5), -1);
  assert.doesNotMatch(source.slice(open, close), /\b(chrome|browser)\./);
});

test("leadership access: the poll's answer first, then a recent one for this key only", () => {
  page("https://www.torn.com/factions.php?step=your");
  gm.tocw_torn_key = "ABCDEFGHIJKLMNOP";
  cw.state.watch = { viewer: { can_lead: true } };
  assert.equal(cw.leaderAccess(), true);
  cw.state.watch = { viewer: { can_lead: false } };
  assert.equal(cw.leaderAccess(), false);
  cw.state.watch = null;
  gm.tocw_leader_access = { k: cw.keyTag("ABCDEFGHIJKLMNOP"), at: Date.now(), lead: true };
  assert.equal(cw.leaderAccess(), true);
  gm.tocw_leader_access.at -= 11 * 60_000;
  assert.notEqual(cw.leaderAccess(), true);
  gm.tocw_leader_access = { k: cw.keyTag("SOMEBODYELSESKEY"), at: Date.now(), lead: true };
  assert.notEqual(cw.leaderAccess(), true);
});

test("members' flags never fall back to page storage", () => {
  page("https://www.torn.com/");
  const get = global.GM_setValue;
  global.GM_setValue = undefined;
  assert.equal(cw.gmSet(cw.STORE.leaderCache, { v: "private" }), false);
  global.GM_setValue = get;
  assert.equal(localStorage.length, 0);
});

test("the bar shows for leadership, not for others, and not beside the extension", async () => {
  // setInterval would keep the test process alive.
  const real = global.setInterval;
  global.setInterval = () => 0;
  try {
    for (const [name, over, mark, want] of [
      ["leadership", {}, false, 1],
      ["member", { canLead: () => false }, false, 0],
      ["switched off", { enabled: () => false }, false, 0],
      ["extension installed", {}, true, 0],
    ]) {
      page("https://www.torn.com/factions.php?step=your", TABS);
      if (mark) document.documentElement.dataset.overseerExtension = "1";
      cw.OverseerPages.start(api(over));
      await wait(350);
      assert.equal(document.querySelectorAll("[data-ovs=fbars]").length, want, name);
    }
  } finally {
    global.setInterval = real;
  }
});
