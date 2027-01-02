import { describe, expect, it } from "vitest";
import { hiddenAttention, hiddenText, matchesProject, menuProjectIds, unlistedAttention, type MenuProject } from "./projectMenuLogic";

const p = (id: string, over: Partial<MenuProject> = {}): MenuProject => ({ id, name: id.toUpperCase(), unread: 0, mentions: 0, ...over });

describe("what the closed project dropdown hides", () => {
  it("counts only the other projects: a red light, what's new and mentions", () => {
    const h = hiddenAttention([
      p("a", { light: { color: "red", why: "a question waits" }, unread: 5, mentions: 2 }),
      p("b", { light: { color: "red", why: "2 blocked tasks" }, unread: 3 }),
      p("c", { light: { color: "amber", why: "slow" }, mentions: 1 }),
      p("d", { light: null }),
    ], "a");
    expect(h).toEqual({ needYou: [{ id: "b", name: "B", why: "2 blocked tasks" }], unread: 3, mentions: 1 });
    expect(hiddenText(h)).toBe("B needs you: 2 blocked tasks. 1 message mentions you in other projects. 3 new in other projects' chats");
  });

  it("says nothing when the others hold nothing to act on, and counts every project with none selected", () => {
    expect(hiddenText(hiddenAttention([p("a", { unread: 4 }), p("b")], "a"))).toBe("");
    expect(hiddenAttention([p("a", { unread: 4 }), p("b", { mentions: 2 })], null)).toMatchObject({ unread: 4, mentions: 2 });
  });
});

describe("the menu's projects", () => {
  const p = (id: string, over: Partial<MenuProject> = {}): MenuProject => ({ id, name: id.toUpperCase(), light: null, unread: 0, mentions: 0, ...over });
  const six = ["a", "b", "c", "d", "e", "f"].map((id) => p(id));

  it("are the open one and the two opened last, then list order, skipping projects that are gone", () => {
    expect(menuProjectIds(six, "d", ["d", "gone", "f", "b", "a"])).toEqual(["d", "f", "b"]);
    expect(menuProjectIds(six, "d", [])).toEqual(["d", "a", "b"]);
    expect(menuProjectIds(six, null, ["f"])).toEqual(["f", "a", "b"]);
    expect(menuProjectIds(six.slice(0, 1), "a", ["a"])).toEqual(["a"]);
  });

  it("always include one that needs the person, however long ago it was opened", () => {
    const red = six.map((x) => (x.id === "e" || x.id === "a" ? { ...x, light: { color: "red", why: "blocked" } } : x));
    expect(menuProjectIds(red, "d", ["f", "b"])).toEqual(["d", "f", "b", "a", "e"]);
  });

  it("leave Browse all exactly what the others hold", () => {
    const some = six.map((x, i) => ({ ...x, unread: i + 1, mentions: i === 5 ? 2 : 0 }));
    expect(unlistedAttention(some, ["a", "b", "c"])).toEqual({ needYou: [], unread: 15, mentions: 2 });
    expect(unlistedAttention(some, six.map((x) => x.id))).toEqual({ needYou: [], unread: 0, mentions: 0 });
  });

  it("are searched by name and subtitle, in any case, without accents", () => {
    const cafe = { name: "Café menu", subtitle: "Spring launch" };
    for (const q of ["", "cafe", "MENU spring", " launch "]) expect(matchesProject(cafe, q), q).toBe(true);
    expect(matchesProject(cafe, "cafe winter")).toBe(false);
  });
});
