// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openViewer, useViewerBackend } from "./attachmentViewer";
import { attachmentTile, sentAttachmentStrip } from "./attachmentTile";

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
    expect(document.querySelector(".viewer-note")?.textContent).toBe("Showing the first page only. The PDF is on the host's Mac.");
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
    expect([...strip.children].map((c) => [c.classList.contains("attach-tile"), c.textContent])).toEqual([[true, ""], [false, "notes.txt"]]);
    expect(strip.querySelector(".attach-kind")).toBeNull();
  });
});
