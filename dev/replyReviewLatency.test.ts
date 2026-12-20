import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

const script = path.join(__dirname, "replyReviewLatency.mjs");
let root = "";
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** A kitchen and a Yoke data folder holding one reply check per cook, each answered. */
function world() {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "latency-"));
  const kitchen = path.join(root, "kitchen");
  const yoke = path.join(root, "yoke");
  const replies = path.join(root, "home/.yoke/replies");
  for (const d of [path.join(yoke, "reply-reviews"), replies]) fs.mkdirSync(d, { recursive: true });
  const now = Date.now();
  // sous is still in the kitchen on its first execution; scout restarted, so its old mailbox
  // holds the ticket; cedar has left the kitchen.
  const cooks = [
    { cook: "sous", ticket: "t0000001", mailbox: "exec-sous" },
    { cook: "scout", ticket: "t0000002", mailbox: "exec-scout-old" },
    { cook: "cedar", ticket: "t0000003", mailbox: "exec-cedar" },
  ];
  const tickets = cooks.map((c, i) => {
    const id = `01MSG${i}`;
    fs.writeFileSync(path.join(yoke, "reply-reviews", `${id}.json`), JSON.stringify({ id, at: now - 60_000 }));
    const box = path.join(kitchen, "agents", c.mailbox, "mailbox");
    fs.mkdirSync(box, { recursive: true });
    fs.writeFileSync(path.join(box, `${c.ticket}.accepted`), "");
    const answer = path.join(replies, `${id}.md`);
    fs.writeFileSync(answer, "ok");
    fs.utimesSync(answer, new Date(now + 5_000), new Date(now + 5_000));
    return { id: c.ticket, cook: c.cook, queued_at: Math.floor((now - 59_000) / 1000), text: `[Yoke preamble v2 · message ${id}]\nCheck this reply.` };
  });
  const agents = [
    { name: "sous", role: "sous", execution: "exec-sous" },
    { name: "scout", role: "reviewer", execution: "exec-scout-new" },
  ];
  fs.writeFileSync(path.join(kitchen, "state.json"), JSON.stringify({ agents, tickets }));
  return execFileSync("node", [script, "--kitchen", kitchen, "--yoke", yoke], {
    env: { ...process.env, HOME: path.join(root, "home") },
    encoding: "utf8",
  });
}

it("finds each ticket's delivery in whichever mailbox took it, and pools every cook but the Concierge", () => {
  const out = world();
  const block = (label: string) => out.split("\n").slice(out.split("\n").indexOf(label), out.split("\n").indexOf(label) + 5);
  // A cook that left the kitchen is a reviewer, not '?'.
  expect(out).toContain("reviewer (cedar)\n");
  expect(out).not.toContain("? (");
  const pool = block("pool (every cook but the Concierge)");
  expect(pool[1]).toMatch(/^ {2}dispatch→answer {4}n= {2}2 /);
  expect(pool[3]).toMatch(/^ {2}queued→delivered {3}n= {2}2 /);
  expect(pool[4]).toMatch(/^ {2}delivered→answer {3}n= {2}2 /);
  expect(block("sous (sous)")[3]).toMatch(/n= {2}1 /);
  expect(out).toContain("no delivery time (left out of the queue and work rows): 0");
});
