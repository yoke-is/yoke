// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { LibraryItem } from "../libraryLogic";

const events = vi.hoisted(() => ({ listen: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => events);

const words = "# The framework\n\n1. **Arrive** and say what's broken.\n\n```preview\n<h1>A page</h1>\n```\n";
const doc: LibraryItem = { id: "d", kind: "file", title: "Repair framework", mime: "text/markdown", size: words.length, excerpt: words, file: "d.md", card: "yoke-1", added_by: "finch", added_at: 2, host_added: true };
const sketch: LibraryItem = { id: "s", kind: "file", title: "How it flows", mime: "image/png", size: 8, excerpt: "", file: "s.png", card: "yoke-1", sketch: true, added_by: "finch", added_at: 1, host_added: true };
let listed: LibraryItem[] = [];
const app = vi.hoisted(() => ({ state: { role: "host", projects: [], joined: [] }, call: vi.fn(), render: vi.fn(), setView: vi.fn() }));
vi.mock("../app", () => app);

const p = { id: "p1", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p1" } } as never;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
let view: typeof import("./libraryView");

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  events.listen.mockReset();
  app.render.mockReset();
  listed = [];
  app.call.mockReset().mockImplementation(async (cmd: string, a: { item?: string }) => {
    if (cmd === "library_list") return listed;
    if (cmd === "library_content") return a.item === "d" ? { mime: "text/markdown", data: btoa(words) } : { mime: "image/png", data: "iVBO" };
    return null;
  });
  view = await import("./libraryView");
});

it("reads the list again when an agent's artifact is kept, only for a project already read", async () => {
  view.watchKept();
  const [name, told] = events.listen.mock.calls[0] as [string, (e: { payload: string }) => void];
  expect(name).toBe("library-changed");
  told({ payload: "p1" });
  expect(app.call).not.toHaveBeenCalled();
  view.libraryItemsIn(p);
  await flush();
  expect(view.libraryItemsIn(p)).toEqual([]);
  app.render.mockClear();
  listed = [doc];
  told({ payload: "p1" });
  await flush();
  expect(view.libraryItemsIn(p)).toEqual([doc]);
  expect(app.render).toHaveBeenCalled();
});

it("shows a document's opening words on its tile, and a sketch whole", () => {
  const tile = view.libraryTile(p, doc);
  expect(tile.querySelector(".words")!.textContent).toBe("The framework\n1. Arrive and say what's broken.\n<h1>A page</h1>");
  expect(view.libraryTile(p, { ...doc, excerpt: "" }).querySelector(".words")).toBeNull();
  expect(view.libraryTile(p, sketch).className).toContain("sketch");
  // Someone's own large file is never parsed as one.
  expect(view.libraryTile(p, { ...doc, size: 262_145 }).querySelector(".words")).toBeNull();
  expect(view.libraryTile(p, { ...doc, size: 262_144 }).querySelector(".words")).not.toBeNull();
});

it("draws a document opened from a card as one, and a page in it only as code", async () => {
  listed = [doc, sketch];
  view.openLibraryItem("p1", "d");
  document.body.replaceChildren(view.libraryView(p));
  await flush();
  document.body.replaceChildren(view.libraryView(p));
  await flush();
  document.body.replaceChildren(view.libraryView(p));
  const read = document.querySelector('[data-item="d"].lib-read .lib-doc')!;
  expect(read.querySelector("ol li strong")!.textContent).toBe("Arrive");
  expect(read.getAttribute("aria-label")).toBe("Repair framework");
  expect(read.querySelector("iframe, .page-preview")).toBeNull();
  expect(read.textContent).toContain("<h1>A page</h1>");
  expect(document.querySelector('[data-item="s"]')!.className).toBe("lib-item");
});
