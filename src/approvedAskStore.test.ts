import { expect, it } from "vitest";
import { approvedAsks, dropApproved, keepApproved, pruneApproved } from "./approvedAskStore";
import type { Bead } from "./boardLogic";

const store = () => {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
};
const approved = (project: string, id: string) => ({ project, id, title: id, ask: "Unblock: yes?", at: 1 });
const bead = (id: string, status: string, labels: string[] = []) => ({ id, title: id, status, labels, dependencies: [] }) as unknown as Bead;
const ids = (s: ReturnType<typeof store>) => approvedAsks(s).map((a) => `${a.project} ${a.id}`);

it("keeps an approval until its task no longer waits, so the same words asked later are asked anew", () => {
  const s = store();
  for (const a of [approved("p", "a"), approved("p", "b"), approved("p", "c"), approved("q", "a")]) keepApproved(a, s);
  pruneApproved("p", [bead("a", "open", ["needs-you"]), bead("b", "open")], s);
  expect(ids(s)).toEqual(["p a", "q a"]);
  dropApproved({ project: "q", id: "a" }, s);
  expect(ids(s)).toEqual(["p a"]);
});

it("reads as none when what was kept can't be read", () => {
  const s = store();
  for (const raw of ["{", "{}", '[{"project":"p"}]']) {
    s.setItem("yoke.inbox.approved", raw);
    expect(approvedAsks(s)).toEqual([]);
  }
});
