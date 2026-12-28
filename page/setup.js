// The settings form. It reads what the bot has, offers what the bot allows, and saves through the
// bot -- which checks it with the same code it runs at startup, so nothing here decides what is
// valid. Everything the bot says is put on the page as text, never markup.
//
// There is no field for a wallet key, on purpose. See the note the page carries about why.
"use strict";

const $ = (id) => document.getElementById(id);
const TIMEOUT_MS = 10000;
const key = location.hash.slice(1);

const el = (tag, className, ...children) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
};

async function ask(path, { method = "GET", body } = {}) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(path, {
      method,
      signal: stop.signal,
      headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const answer = await res.json().catch(() => ({ error: "the bot answered something this page could not read" }));
    if (!res.ok) throw new Error(answer.error || `the bot answered ${res.status}`);
    return answer;
  } finally {
    clearTimeout(timer);
  }
}

let state = null;
let pairs = [];
// Whether the operator asked to see the form on settings that are already finished. Nothing is
// skipped when there is something to fix: "skip the setup" means skip it when it is done.
let editing = false;

/** One pair's row. The tokens come from the bot, so this cannot offer one it would refuse. */
function pairRow(pair, index) {
  const chains = Object.keys(state.tokens);
  const chain = pair.chain && chains.includes(pair.chain) ? pair.chain : chains[0];
  const symbols = state.tokens[chain].map((t) => t.symbol);
  const [base = symbols[0], quote = symbols[1]] = String(pair.pair || "").split("/");

  const select = (value, options, onChange) => {
    const node = el("select");
    for (const option of options) {
      const o = el("option", null, option);
      o.value = option;
      if (option === value) o.selected = true;
      node.append(o);
    }
    node.addEventListener("change", onChange);
    return node;
  };

  const baseSel = select(base, symbols, (e) => { pairs[index].pair = `${e.target.value}/${quoteSel.value}`; draw(); });
  const quoteSel = select(quote, symbols, (e) => { pairs[index].pair = `${baseSel.value}/${e.target.value}`; draw(); });
  const sides = select(pair.sides || "both", ["both", "buy", "sell"], (e) => { pairs[index].sides = e.target.value; });

  const size = el("input");
  size.type = "text";
  size.inputMode = "decimal";
  size.spellcheck = false;
  size.value = pair.size || "";
  size.addEventListener("input", (e) => { pairs[index].size = e.target.value.trim(); });

  const spread = el("input");
  spread.type = "number";
  spread.min = "1";
  spread.max = "9999";
  spread.step = "1";
  spread.value = pair.spreadBps === undefined ? 20 : pair.spreadBps;
  spread.addEventListener("input", (e) => { pairs[index].spreadBps = Number(e.target.value); });

  const remove = el("button", "minor", "Remove");
  remove.type = "button";
  remove.addEventListener("click", () => { pairs.splice(index, 1); draw(); });

  return el("fieldset", "setpair",
    el("legend", null, `${baseSel.value}/${quoteSel.value}`),
    el("label", null, "Base", baseSel),
    el("label", null, "Priced in", quoteSel),
    el("label", null, "Most per swap", size),
    el("label", null, "Spread, hundredths of a percent", spread),
    el("label", null, "Sides", sides),
    pairs.length > 1 ? remove : null);
}

function draw() {
  $("pairs").replaceChildren(...pairs.map(pairRow));
  const type = $("feed-type").value;
  $("feed-http").hidden = type !== "http";
  $("feed-note").textContent = type === "coinbase"
    ? "No key needed, and it sends no timestamp, so the bot can only tell how long ago it answered. Read Coinbase's market data terms first: they restrict making prices from its data."
    : type === "pyth"
      ? "Needs PYTH_API_KEY, and stops when the currency market closes for the weekend."
      : "";
}

function settingsFromForm() {
  const feed = { type: $("feed-type").value };
  if (feed.type === "http") {
    feed.url = $("feed-url").value.trim();
    const where = $("feed-path").value.trim();
    const when = $("feed-time-path").value.trim();
    if (where) feed.path = where;
    if (when) feed.timePath = when;
  }
  const out = { feed, pairs: pairs.map((p) => ({ ...p })) };
  const jump = Number($("max-jump").value);
  if (jump) out.maxJumpBps = jump;
  // Anything the form does not offer is kept exactly as it was, so saving from here can never
  // quietly drop a setting somebody wrote by hand.
  for (const [k, v] of Object.entries(state.settings || {})) {
    if (!Object.hasOwn(out, k)) out[k] = v;
  }
  return out;
}

function showKey() {
  const k = state.key;
  $("key").hidden = false;
  $("key-text").textContent = k.address
    ? `Signing as ${k.address}, from ${k.name}.`
    : k.problem
      ? `${k.name} has something in it that is not a key: ${k.problem}`
      : `${k.name} is empty. Paste your trading wallet's private key into ${k.path}, or make a capped key below.`;
  $("make-key").hidden = !k.empty;
}

function showSecrets() {
  $("secrets").hidden = false;
  $("secret-list").replaceChildren(...state.secrets.map((s) => el("li", s.set ? "set" : "unset",
    el("strong", null, s.name),
    el("span", null, s.set ? " is set" : " is not set"),
    el("span", "note", ` — ${s.why}`))));
}

/** Nothing on the form may be touched while a desk is trading, because it read these settings
 *  when it started and will not read them again. Shown rather than discovered on a failed save. */
function lock(on) {
  for (const node of document.querySelectorAll("#settings input, #settings select, #settings button")) {
    node.disabled = on;
  }
  $("make-key").disabled = on;
}

/** What a finished desk looks like in one line, so the page can say so instead of asking again. */
function summarise() {
  const list = (state.settings.pairs || []).map((p) => {
    const spread = p.spreadBps === undefined ? 20 : p.spreadBps;
    return `${p.pair} up to ${p.size} at ${spread / 100}%`;
  }).join(", ");
  const feed = state.settings.feed ? state.settings.feed.type : "no feed";
  const signer = state.key.address ? `, signing as ${state.key.address}` : "";
  return `${list}, priced from ${feed}${signer}.`;
}

function render() {
  const live = !!state.locked;
  $("lede").textContent = live
    ? "Your desk is trading. Stop it to change anything here."
    : state.exists
      ? `Editing ${state.file}.`
      : `No settings yet. This will write ${state.file}.`;
  // Set up, nothing running, and nothing asked to be changed: offer to start, not to fill a form
  // in again. The form is still a click away, and anything wrong sends you back into it.
  const done = state.ready && !live && !state.elsewhere && !editing;
  $("ready").hidden = !done;
  if (done) $("ready-text").textContent = summarise();
  $("ready-live").disabled = !state.key.address;

  const held = state.elsewhere;
  $("elsewhere").hidden = !held;
  if (held) {
    const since = held.startedAt ? ` since ${new Date(held.startedAt).toLocaleString()}` : "";
    $("elsewhere-text").textContent = `Process ${held.pid} has been running a desk from these settings${since}`
      + `${held.dryRun ? ", as a dry run" : ""}. This page cannot watch it: it belongs to that process.`;
    $("elsewhere-page").hidden = !held.page;
    if (held.page) $("elsewhere-page").href = held.page;
  }

  $("problem").hidden = !state.problem;
  $("problem-text").textContent = state.problem || "";
  $("settings").hidden = done || !!held;
  $("next").hidden = !state.ready || live || done || !!held;
  $("running").hidden = !live;
  $("start").hidden = !state.canStart || !state.ready || live || done || !!held;
  $("start-note").textContent = state.key.address
    ? `A dry run sends nothing and needs no key. Going live quotes for real, signing as ${state.key.address}.`
    : "A dry run sends nothing and needs no key. Going live needs a key in your key file first.";
  $("start-live").disabled = !state.key.address;
  lock(live);
  showKey();
  showSecrets();
  draw();
}

/** Keep the hash, which is what authorises the page, when moving between its two views. */
const go = (where) => { location.href = `${where}${location.hash}`; };

async function startDesk(dryRun, button) {
  button.disabled = true;
  try {
    await ask("/start", { method: "POST", body: { dryRun } });
    go("/monitor");
  } catch (e) {
    failed("The desk could not start", e);
    button.disabled = false;
  }
}

async function load() {
  state = await ask("/settings");
  // A desk this page started is already being watched next door. Nothing here to do, so go there
  // rather than showing a form that refuses every field.
  if (state.locked) { go("/monitor"); return; }
  const s = state.settings || {};
  pairs = (s.pairs && s.pairs.length ? s.pairs : [{ chain: Object.keys(state.tokens)[0], pair: "XSGD/USDC", sides: "both", size: "100", spreadBps: 20 }])
    .map((p) => ({ ...p }));
  $("feed-type").replaceChildren(...state.feedTypes.map((t) => {
    const o = el("option", null, t);
    o.value = t;
    if (s.feed && s.feed.type === t) o.selected = true;
    return o;
  }));
  if (s.feed) {
    $("feed-url").value = s.feed.url && s.feed.url !== "YOUR_RATE_URL" ? s.feed.url : "";
    $("feed-path").value = s.feed.path || "";
    $("feed-time-path").value = s.feed.timePath || "";
  }
  $("max-jump").value = s.maxJumpBps === undefined ? 50 : s.maxJumpBps;
  render();
}

function failed(where, e) {
  $("problem").hidden = false;
  $("problem-text").textContent = `${where}: ${e.message}`;
}

$("settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("save").disabled = true;
  try {
    state = await ask("/settings", { method: "PUT", body: { settings: settingsFromForm() } });
    render();
    $("saved").hidden = false;
    setTimeout(() => { $("saved").hidden = true; }, 3000);
  } catch (err) {
    failed("Those settings were refused", err);
  } finally {
    $("save").disabled = false;
  }
});

$("add-pair").addEventListener("click", () => {
  const chain = Object.keys(state.tokens)[0];
  pairs.push({ chain, pair: `${state.tokens[chain][0].symbol}/${state.tokens[chain][1].symbol}`, sides: "both", size: "100", spreadBps: 20 });
  draw();
});

$("feed-type").addEventListener("change", draw);

$("make-key").addEventListener("click", async () => {
  $("make-key").disabled = true;
  try {
    const out = await ask("/capped-key", { method: "POST" });
    state = out.state;
    render();
    $("key-text").textContent = `The bot's address is ${out.address}. It holds nothing. Set the wallet that holds your tokens in your settings, then approve this address from it.`;
  } catch (e) {
    failed("The key could not be made", e);
  } finally {
    $("make-key").disabled = false;
  }
});

$("run-check").addEventListener("click", async () => {
  $("run-check").disabled = true;
  $("check-results").replaceChildren(el("p", "note", "Testing…"));
  try {
    const out = await ask("/check");
    $("check-results").replaceChildren(
      el("p", "note", `Trading wallet ${out.wallet}, signing as ${out.signer}.`),
      el("ul", "checks", ...out.results.map((r) => el("li", r.ok ? "ok" : "bad",
        el("strong", null, r.ok ? "ok" : "fix"),
        el("span", null, ` ${r.what}`),
        r.fix ? el("span", "note", ` — ${r.fix}`) : null))));
  } catch (e) {
    $("check-results").replaceChildren();
    failed("The test could not run", e);
  } finally {
    $("run-check").disabled = false;
  }
});

for (const [id, dryRun] of [["start-dry", true], ["start-live", false], ["ready-dry", true], ["ready-live", false]]) {
  $(id).addEventListener("click", (e) => startDesk(dryRun, e.currentTarget));
}
$("edit").addEventListener("click", () => { editing = true; render(); });
$("to-monitor").addEventListener("click", (e) => { e.preventDefault(); go("/monitor"); });
$("stop-desk").addEventListener("click", async () => {
  $("stop-desk").disabled = true;
  try {
    await ask("/stop", { method: "POST" });
    await load();
  } catch (e) {
    failed("The desk could not be stopped", e);
  } finally {
    $("stop-desk").disabled = false;
  }
});

$("show-signup").addEventListener("click", async () => {
  try {
    const out = await ask("/signup");
    $("signup").hidden = false;
    $("signup").textContent = JSON.stringify(out, null, 2);
  } catch (e) {
    failed("That could not be read", e);
  }
});

load().catch((e) => { $("lede").textContent = `This page could not reach the bot: ${e.message}`; });
