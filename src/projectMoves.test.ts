// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) });

/** The modules as a new window has them, over what this Mac kept. */
const launch = async () => {
  vi.resetModules();
  return { ...(await import("./projectMoves")), ...(await import("./cardDrafts")), ...(await import("./settingsDrafts")) };
};
beforeEach(() => stored.clear());

it("words typed on a project's cards and in its forms go with it to its new room, and none stay under the old one", async () => {
  const before = await launch();
  before.keepCardDraft("old", "demo-1", "Half a thought");
  before.keepCardDraft("other", "demo-1", "Elsewhere");
  before.keepSettingsDraft(before.projectBox("library-url", "old"), "https://example.com");
  before.keepSettingsDraft(before.projectBox("library-url", "other"), "https://other.example.com");
  before.keepSettingsDraft("guidelines", "Be brief");
  const { moveDrafts, cardDraft } = await launch();
  expect(moveDrafts("old", "new")).toBe(true);
  expect(cardDraft("new", "demo-1")).toBe("Half a thought");
  expect(Object.fromEntries([...stored].map(([k, v]) => [k, JSON.parse(v)]))).toEqual({
    "yoke.card-drafts.new": { "demo-1": "Half a thought" },
    "yoke.card-drafts.other": { "demo-1": "Elsewhere" },
    "yoke.settings-drafts": { "library-url:new": "https://example.com", "library-url:other": "https://other.example.com", guidelines: "Be brief" },
  });
  expect(moveDrafts("old", "new"), "told again").toBe(false);
  // It moved on, and every room it was in is told of, the first one first.
  expect([moveDrafts("old", "newer"), moveDrafts("new", "newer")]).toEqual([true, false]);
  expect([...stored.keys()].sort()).toEqual(["yoke.card-drafts.newer", "yoke.card-drafts.other", "yoke.settings-drafts"]);
  expect([cardDraft("newer", "demo-1"), cardDraft("old", "demo-1")]).toEqual(["Half a thought", "Half a thought"]);
});

it("words already typed in the room it moved to are kept beside them", async () => {
  const d = await launch();
  for (const [room, words] of [["old", "First"], ["new", "second"]]) {
    d.keepCardDraft(room, "demo-1", words);
    d.keepSettingsDraft(d.projectBox("deploy-note", room), words);
  }
  d.setCardFailure("old", "demo-1", "Not sent.");
  d.moveDrafts("old", "new");
  expect([d.cardDraft("new", "demo-1"), d.settingsDraft("deploy-note:new"), d.cardFailure("new", "demo-1")]).toEqual(["First second", "First second", "Not sent."]);
});

it("what settles for the old room after the move is kept for the new one, through a second move", async () => {
  const d = await launch();
  const stand = d.cardDraftsStand("a");
  const settled = d.cardPostGoing("a", "demo-1", "On its way");
  d.moveDrafts("a", "b");
  expect(stored.get("yoke.card-drafts.b")).toBe('{"demo-1":"On its way"}');
  d.moveDrafts("b", "c");
  expect([...stored]).toEqual([["yoke.card-drafts.c", '{"demo-1":"On its way"}']]);
  settled();
  expect([...stored]).toEqual([]);
  expect(stand()).toBe(true);
  d.keepCardDraft("a", "demo-1", "Said last");
  d.keepSettingsDraft("library-url:a", "https://example.com");
  expect([...stored.keys()].sort()).toEqual(["yoke.card-drafts.c", "yoke.settings-drafts"]);
  expect([d.cardDraft("c", "demo-1"), d.settingsDraft("library-url:c")]).toEqual(["Said last", "https://example.com"]);
});

it("leaving the project after the move forgets what was typed before it, and what settles later", async () => {
  const d = await launch();
  const stand = d.cardDraftsStand("old");
  d.keepCardDraft("old", "demo-1", "Half a thought");
  d.moveDrafts("old", "new");
  d.forgetCardDrafts("new");
  expect([stand(), [...stored]]).toEqual([false, []]);
});

it("the old room joined again is a project of its own", async () => {
  const d = await launch();
  const stand = d.cardDraftsStand("old");
  d.keepCardDraft("old", "demo-1", "Before the move");
  d.moveDrafts("old", "new");
  d.ownAgain("old");
  expect(stand()).toBe(false);
  d.keepCardDraft("old", "demo-1", "After");
  expect([d.cardDraft("old", "demo-1"), d.cardDraft("new", "demo-1")]).toEqual(["After", "Before the move"]);
});
