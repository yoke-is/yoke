import { beforeEach, expect, it, vi } from "vitest";

const store = new Map<string, string>();
const platform = { browserGuest: false };
vi.mock("./platform", () => platform);
vi.unmock("./boxDrafts");
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
let drafts: typeof import("./boxDrafts");
beforeEach(async () => {
  store.clear();
  platform.browserGuest = false;
  vi.resetModules();
  drafts = await import("./boxDrafts");
});

it("a browser, which others may use, keeps nothing on disk and reads nothing from it", async () => {
  store.set("yoke.box-drafts.p", '{"#general":{"text":"Hello"}}');
  platform.browserGuest = true;
  vi.resetModules();
  drafts = await import("./boxDrafts");
  expect(drafts.saveBox("q", { "#general": { text: "Hello" } })).toBe(false);
  expect(drafts.onDisk("q")).toBe(false);
  expect(store.has("yoke.box-drafts.q")).toBe(false);
  expect(drafts.savedBox("p")).toEqual({});
});

it("reads what it can of storage it can't make sense of", () => {
  store.set("yoke.box-drafts.p", "not json");
  expect(drafts.savedBox("p")).toEqual({});
  store.set("yoke.box-drafts.p", '{"#general":{"text":"Hello","pastes":[1,"a paste"],"reply":{"id":"m1"},"mentions":"x"},"t1":null}');
  expect(drafts.savedBox("p")).toEqual({ "#general": { text: "Hello", pastes: ["a paste"] } });
});

it("a removed project is kept no more until the window has let it go", () => {
  drafts.saveBox("p", { "#c1": { text: "Our secret" } });
  drafts.forgetBox("p");
  expect(store.size).toBe(0);
  expect(drafts.saveBox("p", { "#c1": { text: "Our secret" } })).toBe(false);
  expect(store.size).toBe(0);
  drafts.dropBoxes((id) => id === "q");
  expect(drafts.saveBox("p", { "#c1": { text: "Hello again" } })).toBe(false);
  drafts.dropBoxes((id) => id === "p");
  expect(drafts.saveBox("p", { "#c1": { text: "Hello again" } })).toBe(true);
  expect(store.get("yoke.box-drafts.p")).toBe('{"#c1":{"text":"Hello again"}}');
});
