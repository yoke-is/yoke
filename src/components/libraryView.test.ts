// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const items = [
  { id: "f1", kind: "file", title: "deck.pdf", mime: "application/pdf", size: 4, excerpt: "", file: "f1.pdf", added_by: "AD", added_at: 2, opens: true },
  { id: "h1", kind: "file", title: "page.html", mime: "text/html", size: 4, excerpt: "", file: "h1.html", added_by: "AD", added_at: 1, opens: false },
  { id: "u1", kind: "url", title: "example.com", mime: "", size: 0, excerpt: "https://example.com", url: "https://example.com", added_by: "AD", added_at: 1 },
];
let refuse: string | null = null;
let drawing: string | null = null;
const editSketch = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./attachments", async (original) => ({ ...(await original<object>()), editSketch }));
const app = {
  state: { role: "host" },
  call: vi.fn(async (cmd: string) => {
    if (cmd === "library_list") return items;
    if (refuse === cmd) throw { kind: "invalid", message: "This file can only be downloaded." };
    if (cmd === "library_sketch") return drawing;
    if (cmd === "library_content") return { mime: "image/png", data: "cGlj" };
    return cmd === "library_download" ? "deck.pdf" : null;
  }),
  render: vi.fn(),
  setView: vi.fn(),
};
vi.mock("../app", () => app);

const { libraryView } = await import("./libraryView");
const { keepingFocus } = await import("../dom");
const { startsAsk } = await import("../drag/selection");
const project = { id: "p1", name: "Yoke", folder: "/", kitchen: { host: "local", name: "p1" } } as never;
const flush = () => new Promise((r) => setTimeout(r, 0));
const show = () => {
  document.body.replaceChildren(libraryView(project));
  return document.body;
};
const button = (label: string) => show().querySelector<HTMLElement>(`[aria-label="${label}"]`);
const calls = (cmd: string) => app.call.mock.calls.filter((c) => (c as unknown[])[0] === cmd).map((c) => (c as unknown[])[1]);

beforeEach(async () => {
  refuse = null;
  app.call.mockClear();
  show();
  await flush();
});

describe("Library file items", () => {
  it("open and download a stored file; a link has neither", async () => {
    button("Open deck.pdf")!.click();
    button("Download deck.pdf")!.click();
    await flush();
    expect(calls("library_open")).toEqual([{ id: "p1", item: "f1" }]);
    expect(calls("library_download")).toEqual([{ id: "p1", item: "f1" }]);
    expect(button("Open https://example.com")).not.toBeNull();
    expect(button("Download example.com")).toBeNull();
    expect(button("Open example.com")).toBeNull();
  });

  it("opens a file from its name too", async () => {
    [...show().querySelectorAll<HTMLElement>(".lib-name")].find((b) => b.textContent === "deck.pdf")!.click();
    await flush();
    expect(calls("library_open")).toEqual([{ id: "p1", item: "f1" }]);
  });

  it("opens a sketch's name in the sketch editor and any other picture's large in Yoke, never in a Mac app", async () => {
    const picture = { id: "s1", kind: "file", title: "Make it blue", mime: "image/png", size: 4, excerpt: "", file: "s1.png", added_by: "AD", added_at: 3, opens: true };
    items.push(picture);
    try {
      const { leaveLibrary } = await import("./libraryView");
      leaveLibrary();
      show();
      await flush();
      const press = async () => {
        [...show().querySelectorAll<HTMLElement>(".lib-name")].find((b) => b.textContent === "Make it blue")!.click();
        await flush();
      };
      drawing = "01JF0000000000000000000001";
      await press();
      expect(calls("library_sketch")).toEqual([{ id: "p1", item: "s1" }]);
      expect(app.setView).toHaveBeenCalledWith("chat");
      expect(editSketch).toHaveBeenCalledWith(project, "01JF0000000000000000000001", "Make it blue");
      expect(document.querySelector(".image-dialog")).toBeNull();
      drawing = null;
      await press();
      expect(document.querySelector(".image-dialog img")?.getAttribute("src")).toBe("data:image/png;base64,cGlj");
      document.querySelector<HTMLElement>(".viewer-close")!.click();
      expect(editSketch).toHaveBeenCalledTimes(1);
      expect(calls("library_open")).toEqual([]);
      button("Open Make it blue")!.click();
      await flush();
      expect(calls("library_open")).toEqual([{ id: "p1", item: "s1" }]);
    } finally {
      items.pop();
      drawing = null;
    }
  });

  it("are dragged by their head, icon and name included, and only ⌥ draws the capture box there", () => {
    const head = show().querySelector<HTMLElement>(".lib-item-head")!;
    expect(head.getAttribute("draggable")).toBe("true");
    for (const part of [head, head.querySelector("svg")!, head.querySelector(".lib-name")!]) {
      expect(startsAsk(part, false)).toBe(false);
      expect(startsAsk(part, true)).toBe(true);
    }
  });

  it("keeps keyboard focus on Open, Download or the name across the redraw that follows", async () => {
    // The app's render() replaces the whole view, as main.ts does.
    app.render.mockImplementation(() => keepingFocus(() => show()));
    try {
      const press = async (find: () => HTMLElement) => {
        const b = find();
        b.focus();
        b.click();
        await flush();
        return document.activeElement;
      };
      const name = () => [...document.querySelectorAll<HTMLElement>(".lib-name")].find((b) => b.textContent === "deck.pdf")!;
      for (const label of ["Open deck.pdf", "Download deck.pdf"]) {
        const at = await press(() => document.querySelector<HTMLElement>(`[aria-label="${label}"]`)!);
        expect(at?.getAttribute("aria-label"), label).toBe(label);
        expect(at?.isConnected).toBe(true);
      }
      const at = await press(name);
      expect(at).toBe(name());
      refuse = "library_download";
      expect((await press(() => document.querySelector<HTMLElement>('[aria-label="Download deck.pdf"]')!))?.getAttribute("aria-label")).toBe("Download deck.pdf");
    } finally {
      app.render.mockReset();
    }
  });

  it("offers Open only for a file the Mac opens; the name of any other downloads it", async () => {
    expect(button("Open page.html")).toBeNull();
    expect(button("Download page.html")).not.toBeNull();
    [...show().querySelectorAll<HTMLElement>(".lib-name")].find((b) => b.textContent === "page.html")!.click();
    await flush();
    expect(calls("library_open")).toEqual([]);
    expect(calls("library_download")).toEqual([{ id: "p1", item: "h1" }]);
  });

  it("says on the name of a file that only downloads that it downloads", () => {
    const name = (t: string) => [...show().querySelectorAll<HTMLElement>(".lib-name")].find((b) => b.textContent === t)!;
    expect(name("page.html").title).toBe("Download page.html");
    expect(name("deck.pdf").title).toBe("deck.pdf");
  });

  it("says where a download went", async () => {
    button("Download deck.pdf")!.click();
    await flush();
    expect(show().querySelector('.lib-status[role="status"]')!.textContent).toBe("Saved to Downloads as deck.pdf.");
  });

  it("says why a file didn't open", async () => {
    refuse = "library_open";
    button("Open deck.pdf")!.click();
    await flush();
    expect(show().querySelector('[role="alert"]')!.textContent).toBe("Couldn't open deck.pdf: This file can only be downloaded.");
  });
});

describe("Library list freshness", () => {
  it("reads the list again each time the Library is opened, not on every redraw", async () => {
    const { leaveLibrary } = await import("./libraryView");
    leaveLibrary();
    show();
    await flush();
    app.call.mockClear();
    show();
    await flush();
    expect(calls("library_list")).toEqual([]);
    const added = { id: "t9", kind: "text", title: "Teammate's notes", mime: "text/plain", size: 5, excerpt: "notes", file: "t9.txt", added_by: "Sam", added_at: 3, opens: true };
    items.unshift(added);
    try {
      leaveLibrary();
      show();
      await flush();
      expect(calls("library_list")).toEqual([{ id: "p1" }]);
      expect(show().textContent).toContain("Teammate's notes");
    } finally {
      items.shift();
    }
  });
});

describe("adding while a save is in flight", () => {
  const open = (label: string) => [...show().querySelectorAll<HTMLElement>(".lib-add")].find((b) => b.textContent === label)!.click();
  const press = (label: string) => [...show().querySelectorAll<HTMLElement>(".lib-panel button")].find((b) => b.textContent === label)!.click();
  /** Holds each library_add until the returned release is called. */
  const holdAdds = () => {
    const call = app.call as unknown as Mock<(cmd: string) => Promise<unknown>>;
    const base = call.getMockImplementation()!;
    let release = () => {};
    call.mockImplementation(async (cmd: string) => {
      if (cmd !== "library_add") return base(cmd);
      await new Promise<void>((r) => (release = r));
      return { id: "n1", kind: "text", title: "Saved", mime: "text/plain", size: 1, excerpt: "", file: "n1.txt", added_by: "AD", added_at: 9 };
    });
    return { release: () => release(), restore: () => call.mockImplementation(base) };
  };

  it("keeps what was typed into the paste fields after pressing Add", async () => {
    const hold = holdAdds();
    try {
      open("Paste content");
      const paste = show().querySelector<HTMLTextAreaElement>(".lib-paste")!;
      const title = show().querySelector<HTMLInputElement>(".lib-title")!;
      paste.value = "first";
      title.value = "One";
      press("Add to Library");
      await flush();
      paste.value = "second, typed while saving";
      hold.release();
      await flush();
      await flush();
      expect(show().querySelector<HTMLTextAreaElement>(".lib-paste")?.value).toBe("second, typed while saving");
      expect(title.value).toBe("");
    } finally {
      hold.restore();
    }
  });

  it("keeps a web address typed after pressing Add link", async () => {
    const hold = holdAdds();
    try {
      open("Add a URL");
      const url = show().querySelector<HTMLInputElement>(".lib-url")!;
      url.value = "https://one.example";
      press("Add link");
      await flush();
      url.value = "https://two.example";
      hold.release();
      await flush();
      await flush();
      expect(show().querySelector<HTMLInputElement>(".lib-url")?.value).toBe("https://two.example");
    } finally {
      hold.restore();
    }
  });
});

describe("a list read that predates an add", () => {
  it("doesn't drop the added item when it answers after the add", async () => {
    const { leaveLibrary } = await import("./libraryView");
    const call = app.call as unknown as Mock<(cmd: string) => Promise<unknown>>;
    const base = call.getMockImplementation()!;
    let answerList = () => {};
    const added = { id: "n2", kind: "url", title: "new.example", mime: "", size: 0, excerpt: "https://new.example", url: "https://new.example", added_by: "AD", added_at: 9 };
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "library_list") {
        const old = [{ ...items[0], id: "t8", title: "From a teammate" }, ...items];
        await new Promise<void>((r) => (answerList = r));
        return old;
      }
      if (cmd === "library_add") return added;
      return base(cmd);
    });
    try {
      leaveLibrary();
      show();
      const tab = [...show().querySelectorAll<HTMLElement>(".lib-add")].find((b) => b.textContent === "Add a URL")!;
      if (tab.getAttribute("aria-expanded") !== "true") tab.click();
      show().querySelector<HTMLInputElement>(".lib-url")!.value = "https://new.example";
      [...show().querySelectorAll<HTMLElement>(".lib-panel button")].find((b) => b.textContent === "Add link")!.click();
      await flush();
      answerList();
      await flush();
      expect(show().textContent).toContain("new.example");
      expect(show().textContent).toContain("From a teammate");
    } finally {
      call.mockImplementation(base);
    }
  });
});

describe("a pill's recheck while an add finishes", () => {
  it("keeps an unknown item loading until the recheck answers, then shows what it found", async () => {
    const { libraryItem } = await import("./libraryView");
    const call = app.call as unknown as Mock<(cmd: string) => Promise<unknown>>;
    const base = call.getMockImplementation()!;
    let answerList = () => {};
    const fresh = { id: "t7", kind: "text", title: "Pill item", mime: "text/plain", size: 1, excerpt: "", file: "t7.txt", added_by: "Sam", added_at: 5 };
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "library_list") {
        const list = [fresh, ...items];
        await new Promise<void>((r) => (answerList = r));
        return list;
      }
      if (cmd === "library_add") return { id: "n3", kind: "url", title: "x.example", mime: "", size: 0, excerpt: "", url: "https://x.example", added_by: "AD", added_at: 9 };
      return base(cmd);
    });
    const state = app.state as { projects?: unknown[] };
    state.projects = [project];
    try {
      expect(libraryItem("p1", "t7")).toBe("loading");
      const tab = [...show().querySelectorAll<HTMLElement>(".lib-add")].find((b) => b.textContent === "Add a URL")!;
      if (tab.getAttribute("aria-expanded") !== "true") tab.click();
      show().querySelector<HTMLInputElement>(".lib-url")!.value = "https://x.example";
      [...show().querySelectorAll<HTMLElement>(".lib-panel button")].find((b) => b.textContent === "Add link")!.click();
      await flush();
      expect(libraryItem("p1", "t7")).toBe("loading");
      answerList();
      await flush();
      expect(libraryItem("p1", "t7")).toMatchObject({ id: "t7" });
    } finally {
      delete state.projects;
      call.mockImplementation(base);
    }
  });
});

describe("a reply kept from the chat before the Library's first list arrives", () => {
  it("is shown once that list answers without it", async () => {
    vi.resetModules();
    const { keptInLibrary, libraryView: fresh } = await import("./libraryView");
    const call = app.call as unknown as Mock<(cmd: string) => Promise<unknown>>;
    const base = call.getMockImplementation()!;
    let answerList = () => {};
    call.mockImplementation(async (cmd: string) => {
      if (cmd === "library_list") {
        const list = [...items];
        await new Promise<void>((r) => (answerList = r));
        return list;
      }
      return base(cmd);
    });
    try {
      fresh(project);
      keptInLibrary("p1", { id: "k1", kind: "text", title: "Kept reply", mime: "text/plain", size: 1, excerpt: "", file: "k1.txt", added_by: "AD", added_at: 9 } as never);
      answerList();
      await flush();
      expect(fresh(project).textContent).toContain("Kept reply");
    } finally {
      call.mockImplementation(base);
    }
  });
});
