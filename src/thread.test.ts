import { describe, expect, it } from "vitest";
import type { Project } from "./logic";
import { completions, elapsed, mentionAt, mentionables, route, splitMentions, SLOW_MS, turns, waitState, type ChatEvent } from "./thread";

const yoke: Project = { id: "Y", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const imac: Project = { id: "I", name: "Pool House iMac", folder: "/i", kitchen: { host: "imac", name: "k" }, chief: "AP" };
const plain: Project = { id: "P", name: "Side Thing", folder: "/p", kitchen: { host: "local", name: "s" } };
const all = [yoke, imac, plain];

describe("route", () => {
  it("sends to the thread's own chief of staff by default", () => {
    expect(route("hello", yoke, all)).toEqual({ kind: "kitchen", project: "Y", label: "AD" });
  });
  it("sends @AP to the iMac's chief of staff, case-insensitively", () => {
    expect(route("@AP hello", yoke, all)).toEqual({ kind: "kitchen", project: "I", label: "AP" });
    expect(route("ask @ap about it", yoke, all).project).toBe("I");
  });
  it("knows projects without a chief name by their slug", () => {
    expect(route("@side-thing hi", yoke, all)).toEqual({ kind: "kitchen", project: "P", label: "Side Thing" });
    expect(route("@pool-house-imac hi", yoke, all).project).toBe("I");
  });
  it("reads a mention before punctuation", () => {
    expect(route("Ask @AP.", yoke, all).project).toBe("I");
    expect(route("@AP, hi", yoke, all).project).toBe("I");
    expect(splitMentions("Ask @AP.", mentionables(all))).toEqual([
      { text: "Ask ", mention: false },
      { text: "@AP", mention: true },
      { text: ".", mention: false },
    ]);
  });
  it("ignores unknown mentions and e-mail addresses", () => {
    expect(route("@nobody hi", yoke, all).project).toBe("Y");
    expect(route("mail me@AP.com", yoke, all).project).toBe("Y");
  });
});

describe("mention autocomplete", () => {
  it("finds the @word at the caret", () => {
    expect(mentionAt("hi @A", 5)).toEqual({ start: 3, query: "A" });
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("hi there", 8)).toBeNull();
    expect(mentionAt("a@b", 3)).toBeNull();
  });
  it("completes known handles by prefix", () => {
    expect(completions("a", mentionables(all)).map((m) => m.handle)).toEqual(["AD", "AP"]);
  });
  it("marks known mentions for display", () => {
    expect(splitMentions("@AP is @nobody free?", mentionables(all))).toEqual([
      { text: "@AP", mention: true },
      { text: " is @nobody free?", mention: false },
    ]);
  });
});

describe("turns", () => {
  const sent = (id: string, at: number): ChatEvent => ({ type: "sent", id, at, text: "q", to: "Y", label: "AD" });
  const reply = (id: string, at: number, is_final: boolean): ChatEvent => ({
    type: "reply", id, at, file: `${id}${is_final ? "" : `.${at}`}.md`, seq: is_final ? null : at, is_final, text: `r${at}`,
  });

  it("groups replies under their message, progress first", () => {
    const t = turns([sent("A", 1), sent("B", 2), reply("A", 9, true), reply("A", 5, false), reply("B", 6, false)]);
    expect(t.map((x) => [x.id, x.answered, x.replies.map((r) => r.text)])).toEqual([
      ["A", true, ["r5", "r9"]],
      ["B", false, ["r6"]],
    ]);
  });
  it("shows a reply file recorded twice only once", () => {
    const r = reply("A", 9, true);
    expect(turns([sent("A", 1), r, r])[0].replies).toHaveLength(1);
  });
  it("is slow after ten minutes without an answer", () => {
    const [t] = turns([sent("A", 0)]);
    expect(waitState(t, SLOW_MS - 1)).toBe("working");
    expect(waitState(t, SLOW_MS)).toBe("slow");
  });
  it("formats elapsed time", () => {
    expect(elapsed(45_000)).toBe("45 s");
    expect(elapsed(72_000)).toBe("1 min 12 s");
    expect(elapsed(3_780_000)).toBe("1 h 3 min");
  });
});
