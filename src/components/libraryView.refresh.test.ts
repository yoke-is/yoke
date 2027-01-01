// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const note = (id: string, title: string, at: number) => ({ id, kind: "text", title, mime: "text/plain", size: 4, excerpt: title, file: `${id}.txt`, added_by: "AD", added_at: at });
let listed = [note("a", "First note", 1)];
const app = {
  state: { role: "host" },
  call: vi.fn(async (cmd: string) => (cmd === "library_list" ? listed : null)),
  render: vi.fn(),
};
vi.mock("../app", () => app);
const web = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("../platform", () => web);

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

  it("waits for a slow read instead of starting another", async () => {
    let answer: (v: typeof listed) => void = () => {};
    app.call.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const before = lists();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(lists()).toBe(before + 1);
    answer(listed);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lists()).toBe(before + 2);
  });

  it("doesn't redraw for a list that came back unchanged", async () => {
    app.render.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(app.render).not.toHaveBeenCalled();
  });
});

describe("the Library list in the web app, which has no Stop", () => {
  it("shows a teammate's item, says once that the owner is offline, and rests while hidden or closed", async () => {
    observeStop(true);
    web.browserGuest = true;
    try {
      listed = [note("b", "Teammate's note", 2), ...listed];
      await vi.advanceTimersByTimeAsync(10_000);
      expect(titles()).toEqual(["Teammate's note", "First note"]);

      app.render.mockClear();
      for (let i = 0; i < 3; i++) app.call.mockRejectedValueOnce({ message: "The owner is offline." });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(app.render).toHaveBeenCalledTimes(1);
      expect(show().textContent).toContain("The owner is offline.");
      expect(titles()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(show().textContent).not.toContain("offline");

      const before = lists();
      const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(30_000);
      hidden.mockRestore();
      leaveLibrary();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(lists()).toBe(before);
    } finally {
      web.browserGuest = false;
    }
  });
});

describe("the Library list after its first read fails", () => {
  it("shows the list at the next refresh, without Try again", async () => {
    leaveLibrary();
    const other = { id: "p2", name: "Side", folder: "/", kitchen: { host: "local", name: "p2" } } as never;
    const page = () => {
      document.body.replaceChildren(libraryView(other));
      return document.body;
    };
    let offline = true;
    const answer = app.call.getMockImplementation()!;
    app.call.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "library_list" && (args as { id?: string })?.id === "p2" && offline) {
        offline = false;
        throw { message: "The owner is offline." };
      }
      return answer(cmd);
    });
    page();
    await flush();
    expect(page().textContent).toContain("The owner is offline.");
    await vi.advanceTimersByTimeAsync(10_000);
    expect([...page().querySelectorAll(".lib-name")].map((n) => n.textContent)).toEqual(["First note"]);
    app.call.mockImplementation(answer);
  });
});
