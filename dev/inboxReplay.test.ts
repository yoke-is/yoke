import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";

const ASK = "<!-- yoke:needs-answer -->\n";
const agentAsk = (id: string, name: string, text: string) => ({ type: "agent_chat", id, at: 1, from: { name, project: "P1" }, to: { name: "Lead", project: "P1" }, text: ASK + text });
const P1 = [
  agentAsk("a1", "Wren", "Which made-up colour?"),
  agentAsk("a2", "Finch", "Which made-up shape?"),
  { type: "sent", id: "m1", at: 2, text: "Made-up words", to: "P1", label: "Concierge" },
  { type: "reply", id: "m1", at: 3, file: "m1.md", seq: null, is_final: true, text: `${ASK}Ship the made-up thing?` },
];
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "inbox-replay-"));
  // An unreadable line, then one still being written, which the app skips too.
  writeFileSync(join(dir, "P1.jsonl"), `${P1.map((e) => JSON.stringify(e)).join("\n")}\nsecret words\n${JSON.stringify(agentAsk("a3", "Wren", "Torn?"))}`);
  writeFileSync(join(dir, "P2.jsonl"), "");
  writeFileSync(join(dir, "notes.txt"), "not a thread");
});
afterEach(() => rmSync(dir, { recursive: true }));

const run = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL("./inboxReplay.mjs", import.meta.url)), ...args], { encoding: "utf8" });

it("lists what waits by id and kind, with no words, and leaves the folder as it was", () => {
  const before = readFileSync(join(dir, "P1.jsonl"), "utf8");
  const { stdout, stderr } = run(dir);
  expect(stderr).toBe("");
  expect(stdout).toBe("Every agent counts as current (no --agents).\nP1: 3 waiting of 4 events\n  reply m1\n  agent_chat a2\n  agent_chat a1\nP2: 0 waiting of 0 events\nTotal: 3 waiting in 2 threads\n");
  expect(readdirSync(dir).sort()).toEqual(["P1.jsonl", "P2.jsonl", "notes.txt"]);
  expect(readFileSync(join(dir, "P1.jsonl"), "utf8")).toBe(before);
});

it("closes a retired agent's question, and shows words only with --preview", () => {
  expect(run(dir, "--agents", "Finch", "--preview").stdout).toContain("P1: 2 waiting of 4 events\n  reply m1 Ship the made-up thing?\n  agent_chat a2 Which made-up shape?\nP2");
});

it("runs another version of the rule", () => {
  const rule = join(dir, "thread.ts");
  writeFileSync(rule, "export const HOST = {}; export const stripMarkers = (t: string) => t; export const waitingAsks = (events: unknown[]) => events.slice(0, 1);");
  expect(run(dir, "--rule", rule).stdout).toContain("P1: 1 waiting of 4 events\n  agent_chat a1\nP2");
});

it("has no default folder", () => {
  const { status, stdout, stderr } = run();
  expect([status, stdout]).toEqual([1, ""]);
  expect(stderr).toMatch(/^Usage: node dev\/inboxReplay\.mjs FOLDER/);
});
