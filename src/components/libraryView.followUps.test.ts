// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryItem } from "../libraryLogic";

const note = (id: string, title: string, added_at: number, follows?: string): LibraryItem =>
  ({ id, kind: "text", title, mime: "text/plain", size: 4, excerpt: title, file: `${id}.txt`, added_by: "AD", added_at, ...(follows ? { follows } : {}) });
let items: LibraryItem[] = [];
let role = "host";
let answer: () => Promise<LibraryItem>;
const app = {
  state: { role: "host", projects: [] },
  setView: vi.fn(),
  call: vi.fn(async (cmd: string, _args?: unknown): Promise<unknown> => (cmd === "library_list" ? items : cmd === "library_add" ? answer() : null)),
  render: vi.fn(),
};
vi.mock("../app", () => app);
vi.mock("../role", async (real) => ({
  ...(await real<typeof import("../role")>()),
  roleIn: () => role,
  isGuestIn: () => role !== "host",
  joinedIn: () => ({ access: "viewer" }),
}));

const { libraryView, forgetLibrary, leaveLibrary } = await import("./libraryView");
const { forgetProjectDrafts } = await import("../settingsDrafts");
const project = { id: "p1", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p1" } } as never;
const flush = () => new Promise((r) => setTimeout(r, 0));
const show = () => (document.body.replaceChildren(libraryView(project)), document.body);
const open = async (list: LibraryItem[]) => {
  items = list;
  show();
  await flush();
  return show();
};
const row = (id: string) => show().querySelector<HTMLElement>(`[data-item="${id}"]`)!;
const threadText = (id: string) => [...row(id).querySelectorAll(".lib-thread > div")].map((d) => d.textContent);
const action = (id: string) => row(id).querySelector<HTMLElement>('[aria-label^="Write a follow-up"]');
const press = (label: string) => [...show().querySelectorAll<HTMLElement>(".lib-panel button")].find((b) => b.textContent === label)!.click();
const write = (words: string) => (show().querySelector<HTMLTextAreaElement>(".lib-paste")!.value = words);
const sent = () => app.call.mock.calls.filter((c) => c[0] === "library_add").map((c) => (c[1] as { item: unknown }).item);
const day = (d: number) => new Date(2026, 11, d, 12).getTime();
const moment = note("m1", "The moment", day(1));

beforeEach(() => {
  leaveLibrary();
  forgetProjectDrafts("p1");
  forgetLibrary("p1");
  role = "host";
  app.call.mockClear();
  answer = async () => note("n1", "It still holds", day(2), "m1");
});

describe("a note that follows up an earlier item", () => {
  it("links to it, and the earlier one lists its follow-ups in order", async () => {
    await open([note("n2", "A week on", day(8), "m1"), note("n1", "Next day", day(2), "m1"), moment]);
    expect(threadText("n1")).toEqual(["Follows up The moment Dec 1"]);
    expect(threadText("m1")).toEqual(["2 follow-ups: Next day Dec 2A week on Dec 8"]);
    row("n1").querySelector<HTMLElement>(".lib-thread-link")!.click();
    expect(row("m1").classList.contains("lib-focus")).toBe(true);
    expect(row("n1").classList.contains("lib-focus")).toBe(false);
  });

  it("says when the earlier item is gone, and shows no thread on an item without one", async () => {
    await open([note("n1", "Next day", day(2), "gone"), moment]);
    expect(threadText("n1")).toEqual(["Follows up an item that is no longer in the Library"]);
    expect(row("m1").querySelector(".lib-thread")).toBeNull();
  });

  it("is written from the earlier item, and both show the link once it is saved", async () => {
    await open([moment]);
    action("m1")!.click();
    expect(show().querySelector(".lib-follows-row")!.textContent).toContain("Follow-up to The moment");
    write("It still holds");
    press("Add follow-up");
    await flush();
    expect(sent()).toEqual([{ kind: "text", title: "", titled: true, text: "It still holds", follows: "m1" }]);
    expect(threadText("n1")).toEqual(["Follows up The moment Dec 1"]);
    expect(threadText("m1")).toEqual(["Follow-up: It still holds Dec 2"]);
    expect(show().querySelector(".lib-panel")).toBeNull();
  });

  it("is added without a link after Don't link, and opens empty after Cancel", async () => {
    await open([moment]);
    action("m1")!.click();
    write("Unrelated");
    press("Cancel");
    expect(show().querySelector(".lib-panel")).toBeNull();
    action("m1")!.click();
    expect(show().querySelector<HTMLTextAreaElement>(".lib-paste")!.value).toBe("");
    write("On its own");
    press("Don't link");
    expect(show().querySelector(".lib-follows-row")).toBeNull();
    press("Add to Library");
    await flush();
    expect(sent()).toEqual([{ kind: "text", title: "", titled: true, text: "On its own" }]);
  });

  it("asks for words before it is added", async () => {
    await open([moment]);
    action("m1")!.click();
    press("Add follow-up");
    await flush();
    expect(sent()).toEqual([]);
    expect(show().querySelector('[role="alert"]')!.textContent).toBe("Write some words to add.");
  });

  it("keeps the words and the link when it can't be saved", async () => {
    await open([moment]);
    action("m1")!.click();
    write("Too late");
    answer = async () => { throw { kind: "invalid", message: "The item this follows up isn't in the Library any more. Add it without the link." }; };
    press("Add follow-up");
    await flush();
    expect(show().querySelector('[role="alert"]')!.textContent).toBe("Couldn't add the follow-up: The item this follows up isn't in the Library any more. Add it without the link.");
    expect(show().querySelector<HTMLTextAreaElement>(".lib-paste")!.value).toBe("Too late");
    expect(show().querySelector(".lib-follows-row")).not.toBeNull();
    expect(show().querySelector<HTMLTextAreaElement>(".lib-paste")!.readOnly).toBe(false);
  });

  it("keeps its words when another item is picked for it", async () => {
    await open([note("o1", "Another", day(3)), moment]);
    action("m1")!.click();
    write("Half a thought");
    action("o1")!.click();
    expect(show().querySelector(".lib-follows-row")!.textContent).toContain("Follow-up to Another");
    expect(show().querySelector<HTMLTextAreaElement>(".lib-paste")!.value).toBe("Half a thought");
  });

  it("can't be changed, sent twice, cancelled or replaced while it is being saved", async () => {
    await open([note("o1", "Another", day(3)), moment]);
    action("m1")!.click();
    write("It still holds");
    let saved = (_: LibraryItem) => {};
    answer = () => new Promise((r) => (saved = r));
    press("Add follow-up");
    await flush();
    const panel = show().querySelector(".lib-follow-panel")!;
    expect([...panel.querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([["Don't link", true], ["Add follow-up", true], ["Cancel", true]]);
    const box = panel.querySelector<HTMLTextAreaElement>(".lib-paste")!;
    expect(box.readOnly).toBe(true);
    expect((action("o1") as HTMLButtonElement).disabled).toBe(true);
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true }));
    await flush();
    expect(sent()).toHaveLength(1);
    saved(note("n1", "It still holds", day(4), "m1"));
    await flush();
    expect(show().querySelector(".lib-follow-panel")).toBeNull();
    expect((action("o1") as HTMLButtonElement).disabled).toBe(false);
  });

  it("gives focus back to its button, unless the person moved it during the save", async () => {
    await open([moment]);
    app.render.mockImplementation(() => void show());
    try {
      action("m1")!.click();
      const cancel = [...document.querySelectorAll<HTMLElement>(".lib-follow-panel button")].find((b) => b.textContent === "Cancel")!;
      cancel.focus();
      cancel.click();
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Write a follow-up to The moment");

      (document.activeElement as HTMLElement).click();
      document.querySelector<HTMLTextAreaElement>(".lib-paste")!.value = "It still holds";
      let saved = (_: LibraryItem) => {};
      answer = () => new Promise((r) => (saved = r));
      [...document.querySelectorAll<HTMLElement>(".lib-follow-panel button")].find((b) => b.textContent === "Add follow-up")!.click();
      await flush();
      const search = document.querySelector<HTMLInputElement>(".lib-search")!;
      app.render.mockImplementation(() => { show(); search.focus(); });
      search.focus();
      saved(note("n1", "It still holds", day(2), "m1"));
      await flush();
      expect(document.querySelector(".lib-follow-panel")).toBeNull();
      expect(document.activeElement).toBe(search);
    } finally {
      app.render.mockReset();
    }
  });

  it("shows a Viewer the links without offering to write one", async () => {
    role = "guest";
    await open([note("n1", "Next day", day(2), "m1"), moment]);
    expect(threadText("n1")).toEqual(["Follows up The moment Dec 1"]);
    expect(action("m1")).toBeNull();
  });
});
