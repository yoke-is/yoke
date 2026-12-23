import { describe, expect, it } from "vitest";
import { fingerprint, hides, itemKey, kindOf, overNow, type DismissItem, type Dismissed } from "./inboxDismissLogic";

const item = (over: Partial<DismissItem> = {}): DismissItem => ({ key: "task|p|t-1", title: "Approve", where: "Yoke", logged: "Task t-1", ...over });
const gone = (ask: string | null, at = 100): Dismissed => ({ key: "task|p|t-1", ask, at, title: "Approve" });

describe("hides", () => {
  it.each<[string, Dismissed | null, Partial<DismissItem>, boolean]>([
    ["nothing dismissed", null, { ask: "a" }, false],
    ["the same ask", gone("a"), { ask: "a" }, true],
    ["the same ask posted again later", gone("a"), { ask: "a", askAt: 500 }, true],
    ["fewer of the things asked then", gone("a b"), { ask: "b" }, true],
    ["one more thing than was asked then", gone("a b"), { ask: "a b c" }, false],
    ["a new ask", gone("a"), { ask: "b", askAt: 500 }, false],
    ["a first ask where there was none", gone(""), { ask: "b", askAt: 500 }, false],
    ["an ask not read yet", gone("a"), {}, true],
    ["no ask left", gone("a"), { ask: "" }, true],
    ["read only after it was dismissed, and older", gone(null), { ask: "a", askAt: 100 }, true],
    ["read only after it was dismissed, at an unknown time", gone(null), { ask: "a" }, true],
    ["written after it was dismissed unread", gone(null), { ask: "a", askAt: 101 }, false],
    ["blocked again since, the same words", gone("a"), { ask: "a", since: 101 }, false],
    ["blocked again since, not read yet", gone("a"), { since: 101 }, false],
    ["blocked before it was dismissed", gone("a"), { ask: "a", since: 100 }, true],
  ])("%s", (_name, d, now, want) => expect(hides(d, item(now))).toBe(want));
});

describe("fingerprint", () => {
  it("ignores spacing and nothing else, the end of a long text included", () => {
    expect(fingerprint(" Deploy  now?\n")).toBe(fingerprint("Deploy now?"));
    const long = "x".repeat(5_000);
    expect(fingerprint(`${long} staging`)).not.toBe(fingerprint(`${long} production`));
    expect(fingerprint(" \n")).toBe("");
  });
});

it("names an item by its kind and what tells it apart", () => {
  expect(itemKey("dm", "p", "u-1")).toBe("dm|p|u-1");
  expect(kindOf("dm|p|u-1")).toBe("dm");
});

describe("overNow", () => {
  it("ends one that asks something new, or that stopped waiting, and no other", () => {
    const list = [gone("a"), { ...gone("a"), key: "task|p|t-2" }, { ...gone("a"), key: "task|p|t-3" }, { ...gone("a"), key: "task|p|t-4" }];
    const waiting = [item({ ask: "a" }), item({ key: "task|p|t-2", ask: "b" })];
    expect(overNow(list, waiting, (k) => k === "task|p|t-3" || k === "task|p|t-1").map((d) => d.key)).toEqual(["task|p|t-2", "task|p|t-3"]);
  });
  it("cuts a project's down to the reasons that still hold, and ends it when none does", () => {
    const d = (key: string, ask: string) => ({ ...gone(ask), key });
    const list = [d("project|a", "x y"), d("project|b", "x"), d("project|c", "x y")];
    const left: Record<string, string> = { "project|a": "y", "project|b": "", "project|c": "x y" };
    expect(overNow(list, [item({ key: "project|c", ask: "x y z" })], () => true, (x) => left[x.key])).toEqual([{ key: "project|a", at: 100, ask: "y" }, { key: "project|b", at: 100 }]);
  });
});
