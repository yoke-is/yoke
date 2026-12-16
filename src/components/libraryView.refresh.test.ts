// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const note = (id: string, title: string, at: number) => ({ id, kind: "text", title, mime: "text/plain", size: 4, excerpt: title, file: `${id}.txt`, added_by: "AD", added_at: at });
let listed = [note("a", "First note", 1)];
/** Holds `library_add` until the test lets it answer. */
let release: (() => void) | null = null;
const app = {
  state: { role: "host" },
  call: vi.fn(async (cmd: string, a?: { item: { title?: string; text?: string; url?: string } }) => {
    if (cmd === "library_list") return listed;
    if (cmd === "library_add") {
      await new Promise<void>((r) => (release = r));
      return note("new", a!.item.title || a!.item.url || "the pasted text", 9);
    }
    return null;
  }),
  render: vi.fn(),
};
vi.mock("../app", () => app);

const { libraryView, leaveLibrary } = await import("./libraryView");
const { observeStop } = await import("../stopSignal");
const project = { id: "p1", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p1" } } as never;
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const show = () => {
  document.body.replaceChildren(libraryView(project));
  return document.body;
};
const titles = () => [...show().querySelectorAll(".lib-name")].map((n) => n.textContent);
const lists = () => app.call.mock.calls.filter((c) => c[0] === "library_list").length;
const press = (text: string) => [...show().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text)!.click();

beforeEach(async () => {
  vi.useFakeTimers();
  observeStop(false);
  listed = [note("a", "First note", 1)];
  show();
  await flush();
});

afterEach(() => {
  leaveLibrary();
  app.call.mockClear();
  app.render.mockClear();
  vi.useRealTimers();
});

describe("the Library list while it's on screen", () => {
  it("shows an item a teammate added without reloading the window", async () => {
    expect(titles()).toContain("First note");
    listed = [note("b", "Teammate's note", 2), ...listed];
    await vi.advanceTimersByTimeAsync(10_000);
    expect(titles()).toEqual(["Teammate's note", "First note"]);
  });

  it("reads the list again when the Library is opened again", async () => {
    const before = lists();
    leaveLibrary();
    listed = [note("b", "Teammate's note", 2), ...listed];
    show();
    await flush();
    expect(lists()).toBe(before + 1);
    expect(titles()).toContain("Teammate's note");
  });

  it("stops asking once the Library is left, while everything is stopped, or while the window is hidden", async () => {
    leaveLibrary();
    let before = lists();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lists()).toBe(before);

    show();
    await flush();
    observeStop(true);
    before = lists();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lists()).toBe(before);
    observeStop(false);

    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    try {
      before = lists();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lists()).toBe(before);
    } finally {
      Object.defineProperty(document, "hidden", { value: false, configurable: true });
    }
  });

  it("doesn't redraw for a list that came back unchanged", async () => {
    app.render.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(app.render).not.toHaveBeenCalled();
  });
});

describe("what was typed while an add was saving", () => {
  const field = <T extends HTMLElement>(sel: string) => show().querySelector<T>(sel)!;

  it("keeps pasted text typed after Add, and clears what was saved", async () => {
    press("Paste content");
    field<HTMLTextAreaElement>(".lib-paste").value = "first words";
    field<HTMLInputElement>(".lib-title").value = "Notes";
    press("Add to Library");
    await flush();
    field<HTMLTextAreaElement>(".lib-paste").value = "first words and more";
    release!();
    await flush();
    expect(field<HTMLTextAreaElement>(".lib-paste").value).toBe("first words and more");
    expect(show().querySelector(".lib-paste"), "the panel stays open with the new words").not.toBeNull();
    field<HTMLTextAreaElement>(".lib-paste").value = "";
    press("Cancel");
  });

  it("clears the paste form and closes it when nothing changed while saving", async () => {
    press("Paste content");
    field<HTMLTextAreaElement>(".lib-paste").value = "first words";
    press("Add to Library");
    await flush();
    release!();
    await flush();
    expect(show().querySelector(".lib-paste")).toBeNull();
    press("Paste content");
    expect(field<HTMLTextAreaElement>(".lib-paste").value).toBe("");
  });

  it("keeps a link typed after Add link", async () => {
    press("Add a URL");
    field<HTMLInputElement>(".lib-url").value = "https://example.com";
    press("Add link");
    await flush();
    field<HTMLInputElement>(".lib-url").value = "https://example.org";
    release!();
    await flush();
    expect(field<HTMLInputElement>(".lib-url").value).toBe("https://example.org");
    field<HTMLInputElement>(".lib-url").value = "";
    press("Cancel");
  });
});
