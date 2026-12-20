#!/usr/bin/env node
// Reply-check latency on this Mac, from records Yoke and Kitchen already keep.
//
//   node dev/replyReviewLatency.mjs [--since ISO] [--until ISO] [--kitchen DIR] [--yoke DIR]
//
// For each reply check Yoke sent (app-data reply-reviews/<hash>.json), it finds the Kitchen
// ticket that carried it (state.json, matched by the review id in the preamble) and splits the
// wait into:
//   dispatch→queued   Yoke's send until Kitchen queued the ticket
//   queued→delivered  Kitchen queue until the cook's mailbox accepted it (<ticket>.accepted)
//   delivered→answer  the cook's work until the answer file (~/.yoke/replies/<id>.md) was written
// and groups them by the cook that took the ticket, so the Concierge (role sous) and pool
// reviewers (role reviewer) are reported apart, with a pooled row for every cook but the
// Concierge. A cook that has left the kitchen counts as a reviewer, and a ticket's delivery is
// found in whichever mailbox took it: a cook that restarted or left has a mailbox under an
// execution state.json no longer names. Kitchen deletes some mailbox files once a ticket is done,
// so those tickets still have no delivery time.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : fallback;
};
const home = os.homedir();
const yoke = opt("yoke", path.join(home, "Library/Application Support/is.yoke.app"));
const kitchens = path.join(home, ".kitchen/kitchens");
const kitchen =
  opt("kitchen") ??
  (fs.existsSync(kitchens) ? fs.readdirSync(kitchens) : [])
    .map((d) => path.join(kitchens, d))
    .find((d) => fs.existsSync(path.join(d, "state.json")));
const reviews = path.join(yoke, "reply-reviews");
for (const [what, dir] of [["Kitchen state", kitchen && path.join(kitchen, "state.json")], ["Yoke reply reviews", reviews]]) {
  if (!dir || !fs.existsSync(dir)) {
    console.error(`${what} not found${dir ? ` at ${dir}` : ""}; pass --kitchen or --yoke.`);
    process.exit(1);
  }
}
const since = Date.parse(opt("since", "1970-01-01T00:00:00Z"));
const until = Date.parse(opt("until", "9999-01-01T00:00:00Z"));

const state = JSON.parse(fs.readFileSync(path.join(kitchen, "state.json"), "utf8"));
const agents = Array.isArray(state.agents) ? state.agents : Object.values(state.agents);
const roles = new Map(agents.map((a) => [a.name, a.role]));
// Reply checks go only to the Concierge (always named sous) and to reviewers, so a cook that has
// left the kitchen was a reviewer.
const roleOf = (cook) => roles.get(cook) ?? (cook === "sous" ? "sous" : "reviewer");
// Every mailbox's accepted tickets, whichever execution they belong to: ticket id → file.
const accepted = new Map();
const agentsDir = path.join(kitchen, "agents");
for (const exec of fs.existsSync(agentsDir) ? fs.readdirSync(agentsDir) : []) {
  const box = path.join(agentsDir, exec, "mailbox");
  let names = [];
  try {
    names = fs.readdirSync(box);
  } catch {}
  for (const n of names) if (n.endsWith(".accepted")) accepted.set(n.slice(0, -".accepted".length), path.join(box, n));
}
const ticketFor = new Map();
for (const t of state.tickets) {
  const m = /^\[Yoke preamble v\d+ · message (\w+)\]/.exec(t.text ?? "");
  if (m) ticketFor.set(m[1], t);
}

const replies = path.join(home, ".yoke/replies");
const mtime = (...candidates) => {
  for (const p of candidates) {
    try {
      return fs.statSync(p).mtimeMs;
    } catch {}
  }
  return null;
};
const birth = (p) => {
  try {
    return fs.statSync(p).birthtimeMs;
  } catch {
    return null;
  }
};

const POOL = "pool (every cook but the Concierge)";
const groups = new Map();
let unmatched = 0;
let unanswered = 0;
let undelivered = 0;
for (const name of fs.readdirSync(reviews)) {
  if (!name.endsWith(".json")) continue;
  let review;
  try {
    review = JSON.parse(fs.readFileSync(path.join(reviews, name), "utf8"));
  } catch {
    continue;
  }
  if (!review.id || !review.at || review.at < since || review.at > until) continue;
  const ticket = ticketFor.get(review.id);
  if (!ticket) {
    unmatched++;
    continue;
  }
  const answer = mtime(path.join(replies, `${review.id}.md`), path.join(replies, "shown", `${review.id}.md`));
  if (answer === null) {
    unanswered++;
    continue;
  }
  // Kitchen records queued_at in seconds.
  const queued = ticket.queued_at * 1000;
  const file = accepted.get(ticket.id);
  const delivered = file ? birth(file) : null;
  const role = roleOf(ticket.cook);
  const keys = [`${role} (${ticket.cook})`, ...(role === "sous" ? [] : [POOL])];
  for (const key of keys) {
    if (!groups.has(key)) groups.set(key, { total: [], toQueue: [], queue: [], work: [] });
    const g = groups.get(key);
    g.total.push(answer - review.at);
    g.toQueue.push(queued - review.at);
    if (delivered !== null) {
      g.queue.push(delivered - queued);
      g.work.push(answer - delivered);
    }
  }
  if (delivered === null) undelivered++;
}

const pct = (xs, p) => {
  if (!xs.length) return "-";
  const s = [...xs].sort((a, b) => a - b);
  return `${Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] / 1000)}s`;
};
const row = (label, xs) => `  ${label.padEnd(18)} n=${String(xs.length).padStart(3)}  p50 ${pct(xs, 50).padStart(6)}  p90 ${pct(xs, 90).padStart(6)}  max ${pct(xs, 100).padStart(6)}`;
const from = opt("since") ? new Date(since).toISOString() : "all";
const to = opt("until") ? new Date(until).toISOString() : "now";
console.log(`kitchen ${kitchen}\nwindow ${from} .. ${to}`);
for (const [key, g] of [...groups].sort()) {
  console.log(key);
  console.log(row("dispatch→answer", g.total));
  console.log(row("dispatch→queued", g.toQueue));
  console.log(row("queued→delivered", g.queue));
  console.log(row("delivered→answer", g.work));
}
console.log(
  `no matching ticket: ${unmatched}; no answer file yet: ${unanswered}; no delivery time (left out of the queue and work rows): ${undelivered}`,
);
