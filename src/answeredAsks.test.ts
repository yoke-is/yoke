import { describe, expect, it } from "vitest";
import { answeredIn, setAnswered } from "./answeredAsks";
import type { Author } from "./thread";

/** A stand-in for the window's storage that a new window (a restart) reads again. */
function memoryStore() {
  const kept = new Map<string, string>();
  return { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), kept };
}

const host: Author = { name: "Ana", role: "host" };
const guest: Author = { id: "m1", name: "Sam", role: "guest" };

describe("questions marked answered", () => {
  it("keeps each person's marks by project, for a later window too, and takes one off on Undo", () => {
    const store = memoryStore();
    setAnswered(host, "p1", "posted|o1", true, store);
    setAnswered(host, "p1", "agent_chat|a1", true, store);
    expect([...answeredIn(host, "p1", store)]).toEqual(["posted|o1", "agent_chat|a1"]);
    expect(answeredIn(host, "p2", store).size).toBe(0);
    expect(answeredIn(guest, "p1", store).size).toBe(0);
    // What a restarted window reads: the same text, parsed again.
    const again = memoryStore();
    again.setItem("yoke.answered", store.kept.get("yoke.answered")!);
    expect([...answeredIn(host, "p1", again)]).toEqual(["posted|o1", "agent_chat|a1"]);
    setAnswered(host, "p1", "posted|o1", false, store);
    expect([...answeredIn(host, "p1", store)]).toEqual(["agent_chat|a1"]);
    expect(JSON.parse(store.kept.get("yoke.answered")!)).toEqual({ host: { p1: ["agent_chat|a1"] } });
  });

  it("gives back the same set while nothing changed, and starts over from text it can't read", () => {
    const store = memoryStore();
    setAnswered(guest, "p1", "posted|o1", true, store);
    expect(answeredIn(guest, "p1", store)).toBe(answeredIn(guest, "p1", store));
    expect(JSON.parse(store.kept.get("yoke.answered")!)).toEqual({ "guest:m1": { p1: ["posted|o1"] } });
    store.setItem("yoke.answered", "not json");
    expect(answeredIn(guest, "p1", store).size).toBe(0);
    store.setItem("yoke.answered", JSON.stringify({ host: { p1: ["posted|o1", 7] } }));
    expect([...answeredIn(host, "p1", store)]).toEqual(["posted|o1"]);
  });

  it("keeps a project's newest 200 marks", () => {
    const store = memoryStore();
    for (let i = 0; i < 201; i++) setAnswered(host, "p1", `posted|o${i}`, true, store);
    const kept = [...answeredIn(host, "p1", store)];
    expect(kept.length).toBe(200);
    expect(kept[0]).toBe("posted|o1");
    expect(kept.at(-1)).toBe("posted|o200");
  });
});
