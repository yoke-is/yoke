// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openViewer, useViewerBackend } from "./attachmentViewer";
import { attachmentTile, sentAttachmentStrip, useReveal } from "./attachmentTile";

const page = (n: number) => `data:image/png;base64,${btoa(`page${n}`)}`;
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
let near = () => {};
vi.stubGlobal("IntersectionObserver", class {
  constructor(cb: (e: { isIntersecting: boolean }[]) => void) { near = () => cb([{ isIntersecting: true }]); }
  observe() {}
  disconnect() {}
});
const shown = () => [...document.querySelectorAll<HTMLImageElement>(".viewer-pages img")].map((i) => i.getAttribute("src"));

describe("the attachment viewer", () => {
  let call: ReturnType<typeof vi.fn>;
  let host = true;
  beforeEach(() => {
    host = true;
    call = vi.fn(async (_cmd: string, a: { from: number; count: number }) => {
      const pages = [];
      for (let i = a.from; i < Math.min(6, a.from + a.count); i++) pages.push(page(i));
      return { total: 6, pages };
    });
    useViewerBackend(async () => ({ call: call as never, host }));
  });
  afterEach(() => document.body.replaceChildren());

  it("closes on Escape and gives focus back to what opened it", () => {
    const opener = document.body.appendChild(document.createElement("button"));
    openViewer({ name: "shot.png", picture: page(0) }, opener);
    expect(document.querySelector(".image-dialog img")?.getAttribute("src")).toBe(page(0));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close image");
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector(".image-scrim")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("closes on a click outside the picture, not on one inside it", () => {
    openViewer({ name: "shot.png", picture: page(0) });
    document.querySelector<HTMLElement>(".image-dialog img")!.click();
    expect(document.querySelector(".image-scrim")).not.toBeNull();
    document.querySelector<HTMLElement>(".image-scrim")!.click();
    expect(document.querySelector(".image-scrim")).toBeNull();
  });

  it("offers each image action, keeps the viewer open for copy and download, and closes for Chat", async () => {
    const copy = vi.fn(async () => {});
    const download = vi.fn(async () => true);
    const chat = vi.fn(() => expect(document.querySelector(".image-scrim")).toBeNull());
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy, download, chat })!;
    const buttons = [...viewer.querySelectorAll<HTMLButtonElement>(".viewer-actions button")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Copy", "Download", "Annotate", "Share", "Chat"]);
    expect(buttons.every((b) => b.textContent === "" && b.title !== "")).toBe(true);
    expect(buttons[2].getAttribute("aria-disabled")).toBe("true");
    expect(buttons[2].title).toContain("coming soon");
    buttons[2].click();
    expect(buttons[3].getAttribute("aria-expanded")).toBe("false");
    for (const action of [copy, download, chat]) expect(action).not.toHaveBeenCalled();

    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement).toBe(buttons[0]);
    buttons[0].click();
    await flush();
    expect(copy).toHaveBeenCalledOnce();
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Image copied.");
    buttons[1].click();
    await flush();
    expect(download).toHaveBeenCalledOnce();
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Image saved.");
    expect(viewer.isConnected).toBe(true);
    buttons[4].click();
    expect(chat).toHaveBeenCalledOnce();
    expect(viewer.isConnected).toBe(false);
  });

  it("reports image action failures and leaves the status blank when the save picker is dismissed", async () => {
    const copy = vi.fn(async () => { throw new Error("Clipboard refused the write"); });
    const download = vi.fn(async () => false);
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, { copy, download, chat: vi.fn() })!;
    viewer.querySelector<HTMLButtonElement>('[aria-label="Copy"]')!.click();
    await flush();
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("Couldn't copy the image. Try again.");
    viewer.querySelector<HTMLButtonElement>('[aria-label="Download"]')!.click();
    await flush();
    expect(viewer.querySelector(".viewer-note")?.textContent).toBe("");
  });

  it("posts the displayed picture only after Send and offers Undo for the confirmed post", async () => {
    let finish!: (post: { id: string; url: string }) => void;
    call.mockImplementation(async (command) => {
      if (command === "social_x_status") return { available: true, username: "yoke_demo" };
      if (command === "social_x_publish") return new Promise((resolve) => { finish = resolve; });
    });
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, {
      copy: vi.fn(), download: vi.fn(), chat: vi.fn(),
    })!;
    const share = viewer.querySelector<HTMLButtonElement>('[aria-label="Share"]')!;
    const image = viewer.querySelector("img")!;
    image.src = page(2);
    share.click();
    await flush();
    const checkbox = viewer.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const fields = viewer.querySelector<HTMLElement>(".viewer-share-fields")!;
    const text = fields.querySelector("textarea")!;
    const form = text.closest("form")!;
    const send = form.querySelector("button")!;
    const submit = () => form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(document.activeElement).toBe(checkbox);
    expect(fields.hidden).toBe(true);
    checkbox.click();
    expect(fields.hidden).toBe(false);
    expect(send.disabled).toBe(true);
    text.value = "An example from Yoke";
    text.dispatchEvent(new Event("input"));
    expect(call.mock.calls.map(([command]) => command)).toEqual(["social_x_status"]);

    submit();
    submit();
    expect(send.disabled).toBe(true);
    viewer.querySelector<HTMLButtonElement>(".viewer-close")!.click();
    expect(viewer.isConnected).toBe(true);
    expect(call).toHaveBeenCalledWith("social_x_publish", {
      picture: page(2), text: "An example from Yoke", expectedUsername: "yoke_demo",
    });
    finish({ id: "123", url: "https://x.com/yoke_demo/status/123" });
    await flush();
    expect(viewer.querySelector(".viewer-share [role=status]")?.textContent).toBe("Posted to X as @yoke_demo.");
    submit();
    expect(call.mock.calls.filter(([command]) => command === "social_x_publish")).toHaveLength(1);
    [...viewer.querySelectorAll("button")].find((b) => b.textContent === "Undo")!.click();
    await flush();
    expect(call).toHaveBeenLastCalledWith("social_x_undo", { id: "123" });
    expect(viewer.querySelector(".viewer-share [role=status]")?.textContent).toBe("Post removed from X.");
  });

  it("offers Settings when no X account is connected and closes Share on Escape", async () => {
    call.mockResolvedValueOnce({ available: true, username: null });
    const viewer = openViewer({ name: "Selection", picture: page(0) }, null, {
      copy: vi.fn(), download: vi.fn(), chat: vi.fn(),
    })!;
    const share = viewer.querySelector<HTMLButtonElement>('[aria-label="Share"]')!;
    share.click();
    await flush();
    expect(viewer.querySelector<HTMLElement>(".viewer-share-destination")!.hidden).toBe(true);
    expect([...viewer.querySelectorAll("button")].find((b) => b.textContent === "Open Social accounts")!.hidden).toBe(false);
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(viewer.isConnected).toBe(true);
    expect(share.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(share);
  });

  it("shows a PDF's first page at once, then its pages from this Mac", async () => {
    const kept = "data:image/png;base64,a2VwdA==";
    openViewer({ name: "deck.pdf", picture: kept, pdf: { path: "/Users/me/deck.pdf" } });
    expect(shown()).toEqual([kept]);
    await flush();
    expect(call).toHaveBeenCalledWith("pdf_pages", { path: "/Users/me/deck.pdf", from: 0, count: 4 });
    // The sharper first page takes the kept picture's place.
    expect(shown()).toEqual([page(0), page(1), page(2), page(3)]);
    expect(document.querySelector(".viewer-detail")?.textContent).toBe("PDF · 6 pages");
    // The rest load once the end of the pages comes near the view.
    expect(document.querySelector(".viewer-more")).not.toBeNull();
    near();
    await flush();
    expect(call).toHaveBeenLastCalledWith("pdf_pages", { path: "/Users/me/deck.pdf", from: 4, count: 4 });
    expect(shown()).toHaveLength(6);
    expect(document.querySelector(".viewer-more")).toBeNull();
    expect(document.querySelector<HTMLElement>(".viewer-note")!.hidden).toBe(true);
    // Tab stays inside: Close, then the scrollable pages.
    const dialog = document.querySelector<HTMLElement>(".image-dialog")!;
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement?.classList.contains("viewer-pages")).toBe(true);
    dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close PDF");
  });

  it("says how much shows when a later batch fails, or comes back empty", async () => {
    openViewer({ name: "deck.pdf", picture: page(0), pdf: { path: "/Users/me/deck.pdf" } });
    await flush();
    call.mockRejectedValueOnce({ kind: "invalid", message: "Couldn't read that PDF." });
    near();
    await flush();
    expect(shown()).toHaveLength(4);
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing pages 1–4 of 6. Couldn't read that PDF.");
    expect(document.querySelector(".viewer-more")).toBeNull();
    document.body.replaceChildren();
    openViewer({ name: "deck.pdf", picture: page(0), pdf: { path: "/Users/me/deck.pdf" } });
    await flush();
    call.mockResolvedValueOnce({ total: 6, pages: [] });
    near();
    await flush();
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing pages 1–4 of 6. The rest couldn't be drawn.");
  });

  it("drops pages that arrive after it closed", async () => {
    let answer!: (p: unknown) => void;
    call.mockReturnValueOnce(new Promise((r) => (answer = r)));
    openViewer({ name: "deck.pdf", picture: page(0), pdf: { path: "/Users/me/deck.pdf" } });
    await flush();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    answer({ total: 6, pages: [page(0), page(1)] });
    await flush();
    expect(document.querySelector(".image-scrim")).toBeNull();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("says why only the first page shows when the rest can't be read", async () => {
    call.mockRejectedValueOnce({ kind: "invalid", message: "/tmp/x.pdf isn't on this Mac." });
    openViewer({ name: "x.pdf", picture: page(0), pdf: { path: "/tmp/x.pdf" } });
    await flush();
    expect(shown()).toEqual([page(0)]);
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing the first page only. /tmp/x.pdf isn't on this Mac.");
    document.body.replaceChildren();
    host = false;
    openViewer({ name: "x.pdf", picture: page(0), pdf: { path: "/tmp/x.pdf" } });
    await flush();
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing the first page only. The PDF is on the project owner's Mac.");
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("attachment thumbnails", () => {
  afterEach(() => document.body.replaceChildren());

  it("tag a PDF, keep the bottom right corner free, and open the larger picture", () => {
    const tile = document.body.appendChild(attachmentTile({ name: "deck.pdf", picture: page(9), large: page(0), pdf: true, path: "/Users/me/deck.pdf" }));
    expect(tile.querySelector(".attach-kind")?.textContent).toBe("PDF");
    expect(tile.querySelector(".attach-actions-slot")?.childElementCount).toBe(0);
    tile.querySelector<HTMLButtonElement>(".attach-open")!.click();
    expect(document.querySelector(".image-dialog.pdf .viewer-pages img")?.getAttribute("src")).toBe(page(0));
  });

  it("in a sent message, show pictures as thumbnails and other files by name", () => {
    const strip = sentAttachmentStrip([
      { path: "/a/shot.png", name: "shot.png", picture: page(1), pdf: false },
      { path: "/a/notes.txt", name: "notes.txt", pdf: false },
    ]);
    expect([...strip.children].map((c) => [!!c.querySelector(".attach-tile"), c.textContent])).toEqual([[true, "shot.png"], [false, "notes.txt"]]);
    expect(strip.querySelector(".attach-kind")).toBeNull();
  });

  /** Every path-like string a person could see or hear: text, tooltips and labels. */
  const seen = (el: HTMLElement) => [el.textContent ?? "", ...[...el.querySelectorAll("*")].flatMap((e) => ["title", "aria-label", "alt"].map((a) => e.getAttribute(a) ?? ""))].join("\n");
  const files = () => [
    { path: "/private/var/folders/x/Screenshot-1.png", name: "Screenshot-1.png", picture: page(1), pdf: false },
    { path: "/private/var/folders/x/deck.pdf", name: "deck.pdf", picture: page(2), pdf: true },
    { path: "/private/var/folders/x/notes.txt", name: "notes.txt", pdf: false },
  ];

  it("in a sent message, never show a file's path; the host's file names show the file in Finder", async () => {
    const revealed: string[] = [];
    useReveal(async (path) => { revealed.push(path); });
    const strip = document.body.appendChild(sentAttachmentStrip(files(), true));
    expect(seen(strip)).not.toContain("/private");
    const names = [...strip.querySelectorAll<HTMLButtonElement>("button.attach-caption")];
    expect(names.map((b) => b.textContent)).toEqual(["Screenshot-1.png", "deck.pdf"]);
    names[1].click();
    await flush();
    expect(revealed).toEqual(["/private/var/folders/x/deck.pdf"]);
  });

  it("show a guest the file names as plain text, with nothing to click", () => {
    const strip = sentAttachmentStrip(files(), false);
    expect(seen(strip)).not.toContain("/private");
    expect(strip.querySelector("button.attach-caption")).toBeNull();
    expect([...strip.querySelectorAll(".attach-caption")].map((c) => c.textContent)).toEqual(["Screenshot-1.png", "deck.pdf"]);
  });

  it("say why Finder didn't show the file: Stop's own words, else a plain line, never a raw error", async () => {
    for (const [err, said] of [
      [{ kind: "stopped", message: "Everything is stopped. Resume to show a file in Finder." }, "Everything is stopped. Resume to show a file in Finder."],
      [{ kind: "refused", message: "That file isn't on this Mac" }, "That file isn't on this Mac"],
      [{ kind: "failed", message: "open: /usr/bin/open exited 1" }, "Finder couldn't show that file."],
    ] as const) {
      useReveal(async () => { throw err; });
      document.body.replaceChildren(sentAttachmentStrip(files(), true));
      document.querySelector<HTMLButtonElement>("button.attach-caption")!.click();
      await flush();
      expect(document.querySelector(".toast")?.textContent).toBe(said);
    }
  });
});
