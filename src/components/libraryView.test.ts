// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const items = [
  { id: "f1", kind: "file", title: "deck.pdf", mime: "application/pdf", size: 4, excerpt: "", file: "f1.pdf", added_by: "AD", added_at: 2 },
  { id: "u1", kind: "url", title: "example.com", mime: "", size: 0, excerpt: "https://example.com", url: "https://example.com", added_by: "AD", added_at: 1 },
];
let refuse: string | null = null;
const app = {
  state: { role: "host" },
  call: vi.fn(async (cmd: string) => {
    if (cmd === "library_list") return items;
    if (refuse === cmd) throw { kind: "invalid", message: "This file can only be downloaded." };
    return cmd === "library_download" ? "deck.pdf" : null;
  }),
  render: vi.fn(),
};
vi.mock("../app", () => app);

const { libraryView } = await import("./libraryView");
const { keepingFocus } = await import("../dom");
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

  it("says why a file didn't open", async () => {
    refuse = "library_open";
    button("Open deck.pdf")!.click();
    await flush();
    expect(show().querySelector('[role="alert"]')!.textContent).toBe("Couldn't open deck.pdf: This file can only be downloaded.");
  });
});

describe("Library paste form", () => {
  it("marks the title the person typed, so agents may see it", async () => {
    const byText = (t: string) => [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.includes(t))!;
    byText("Paste content").click();
    show();
    document.querySelector<HTMLInputElement>(".lib-title")!.value = "Roadmap";
    document.querySelector<HTMLTextAreaElement>(".lib-paste")!.value = "Ship it";
    byText("Add to Library").click();
    await flush();
    expect(calls("library_add")).toEqual([{ id: "p1", item: { kind: "text", title: "Roadmap", titled: true, text: "Ship it" } }]);
  });
});
