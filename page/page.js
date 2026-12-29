// Shows what the bot says about itself. Everything it says is put on the page as text, never markup:
// some of it, such as the name of a swap, was written by somebody else.
"use strict";

const $ = (id) => document.getElementById(id);
const EVERY_MS = 2000;
// Longer than this without an answer, and what is on the page is no longer true.
const TIMEOUT_MS = 5000;

const el = (tag, className, ...children) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c !== null));
  return node;
};
const price = (v) => Number(v).toLocaleString(undefined, { minimumSignificantDigits: 6, maximumSignificantDigits: 6 });
const amount = (v) => Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 });
const names = (pairs) => new Intl.ListFormat().format(pairs.map((p) => p.pair));

function headline(s) {
  const live = s.pairs.filter((p) => p.live);
  switch (s.state) {
    case "quoting": return [`Quoting ${names(live)}`, "Your prices are going to Hoyena. Swaps you win appear below."];
    case "paused": return ["Quoting is paused", "The bot is connected, and starts again by itself when it can."];
    case "refused": return ["Hoyena turned the bot away", `Hoyena says: ${s.refusal}. The bot keeps trying.`];
    case "connecting": return ["Connecting to Hoyena", "Nobody can see your prices yet. The bot keeps trying."];
    case "dry-run": return ["Dry run", "These are the prices you would quote. Nothing is sent to Hoyena."];
    default: return ["Trading is stopped", s.managed
      ? "Your prices are down. Go back to your settings to start it again."
      : "Your prices are down. To start again, press Ctrl-C where the bot is running, then run it again."];
  }
}

function priceBox(kind, label, level, p, off) {
  return el("div", `${kind}${level ? " on" : ""}`,
    el("span", "", label),
    el("strong", "", level ? price(level.price) : "–"),
    el("span", "", level ? `up to ${amount(level.size)} ${p.base}` : off));
}

function pairSection(p, s) {
  const title = el("h2", "", p.pair);
  if (!p.live) {
    const waiting = s.state === "stopped" ? "Not quoting." : "Waiting for the connection to Hoyena.";
    const market = p.market ? ` The market rate is ${price(p.market)}.` : "";
    return el("article", "pair paused", title, el("p", "note", (p.why || waiting) + market));
  }
  const off = (side, token) => (p.sides === "both" || p.sides === side ? `no ${token} available` : "turned off in your settings");
  return el("article", "pair", title,
    el("p", "note", `${p.quote} for each ${p.base}, with a ${p.spreadBps / 100}% spread`),
    el("div", "prices",
      priceBox("buy", "You buy at", p.buy, p, off("buy", p.quote)),
      el("div", "market", el("span", "", "Market rate"), el("strong", "", p.market ? price(p.market) : "–")),
      priceBox("sell", "You sell at", p.sell, p, off("sell", p.base))));
}

const WORDS = { signed: "Signed", filled: "Filled", failed: "Failed", declined: "Declined" };

function swapRow(w, s) {
  const both = w.side && w.base.amount && w.quote.amount;
  const what = both
    ? `${w.side === "sell" ? "Sell" : "Buy"} ${amount(w.base.amount)} ${w.base.symbol} for ${amount(w.quote.amount)} ${w.quote.symbol}`
    : "A swap";
  const why = w.state === "signed" ? (s.state === "stopped" ? "Check your wallet for the result" : "Waiting for the result") : w.why;
  let proof = "";
  if (w.tx) {
    proof = el("a", "", "View on Solscan");
    proof.href = `https://solscan.io/tx/${encodeURIComponent(w.tx)}`;
    proof.target = "_blank";
    proof.rel = "noopener noreferrer";
  }
  return el("li", "", el("span", "", what), el("span", w.state, WORDS[w.state]),
    el("span", "note", [new Date(w.at).toLocaleTimeString(), why].filter(Boolean).join(" · ")), el("span", "note", proof));
}

// The last status the page drew, so that asking "stop?" can describe what stopping will do.
let last = null;

function show(s) {
  document.body.dataset.state = s.state;
  const [title, text] = headline(s);
  // Only when it changes: a screen reader reads this line out each time it is set.
  if ($("headline").textContent !== title) $("headline").textContent = title;
  $("explain").textContent = text;
  document.title = `${title} · Argonaut`;
  $("stop").hidden = s.state === "stopped" || (s.dryRun && !s.managed);
  $("stop").textContent = s.dryRun ? "Stop the dry run" : "Stop trading";
  last = s;
  $("main").hidden = false;
  $("pairs").replaceChildren(...s.pairs.map((p) => pairSection(p, s)));

  $("wallet").hidden = !s.balances;
  if (s.balances) {
    $("balances").replaceChildren(...s.balances.tokens.map((t) => el("div", "",
      el("dt", "", t.symbol), el("dd", "", t.amount === null ? "Not read yet" : amount(t.amount)))));
    const age = s.balances.ageMs;
    $("balance-note").textContent = age !== null && age > 30000 ? `Last read ${Math.round(age / 60000) || "under 1"} min ago. The bot cannot reach Solana.` : "";
    $("address").textContent = s.wallet;
  }
  $("no-swaps").textContent = s.swaps.length ? "" : (s.dryRun ? "A dry run is never sent a swap." : "None yet.");
  // Left alone unless it changed, so that a link can be clicked while the page refreshes.
  const seen = JSON.stringify([s.state, s.swaps]);
  if ($("swaps").dataset.seen !== seen) {
    $("swaps").dataset.seen = seen;
    $("swaps").replaceChildren(...s.swaps.map((w) => swapRow(w, s)));
  }
  $("since").textContent = s.startedAt
    ? `Since the bot started, ${new Date(s.startedAt).toLocaleString()}. Older swaps are in its log.`
    : "";
}

/** Nothing on the page can be trusted, so none of it stays. */
function lost(title, text) {
  document.body.dataset.state = "lost";
  if ($("headline").textContent !== title) $("headline").textContent = title;
  $("explain").textContent = text;
  document.title = `${title} · Argonaut`;
  $("stop").hidden = true;
  $("main").hidden = true;
}

async function ask(path, method = "GET") {
  const res = await fetch(path, {
    method, headers: { authorization: `Bearer ${location.hash.slice(1)}` }, signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

let latest = 0;
/** Ask, and show the answer unless a later question has been asked since. */
async function refresh(path, method) {
  latest += 1;
  const mine = latest;
  const s = await ask(path, method);
  if (mine !== latest) return;
  // A desk that has been let go rather than only halted: its settings can be changed again, and
  // that is where the operator is going next. The hash goes too, because it is what authorises
  // either view.
  if (s && s.released) { location.href = `/${location.hash}`; return; }
  if (s) show(s);
  else lost("This link does not work", "The bot makes a new link each time it starts. Open the one it printed last.");
}

async function poll() {
  try { await refresh("status"); } catch {
    lost("No answer from the bot", "It may have been closed. Look at the window where it was running.");
  }
  setTimeout(poll, EVERY_MS);
}

$("stop").addEventListener("click", () => {
  const dry = !!(last && last.dryRun);
  const managed = !!(last && last.managed);
  $("confirm-title").textContent = dry ? "Stop the dry run?" : "Stop trading?";
  $("confirm-what").textContent = dry
    // Nothing was ever sent, so there is nothing to unwind and nothing to warn about.
    ? "Nothing has been sent to Hoyena, so there is nothing to undo. This takes you back to your settings."
    : managed
      ? "The bot takes its prices down and signs nothing more. A swap it has already signed may still go through. This takes you back to your settings, where you can start it again."
      : "The bot takes its prices down and signs nothing more. A swap it has already signed may still go through. To start again, press Ctrl-C where the bot is running, then run it again.";
  $("keep").textContent = dry ? "Keep it running" : "Keep trading";
  $("really").textContent = dry ? "Stop the dry run" : "Stop trading";
  $("stop-failed").textContent = "";
  $("confirm").showModal();
});
$("keep").addEventListener("click", () => $("confirm").close());
$("really").addEventListener("click", async () => {
  $("really").disabled = true;
  try {
    await refresh("stop", "POST");
    $("confirm").close();
  } catch {
    $("stop-failed").textContent = "The bot did not answer. To be sure it stops, press Ctrl-C where it is running.";
  }
  $("really").disabled = false;
});
poll();
