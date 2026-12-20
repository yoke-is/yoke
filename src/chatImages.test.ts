// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
vi.mock("./app", () => ({ call: (...a: unknown[]) => call(...a) }));

import { forgetImages, imageData, imageRef, inlineImages, withImages } from "./chatImages";
import { parseMarkdown } from "./markdown";
import { messageImage } from "./components/messageImage";
import { copyButton } from "./components/copyButton";

const PNG = "data:image/png;base64,aGVsbG8=";
const REF = `yoke-image:01T.120.0.${PNG.length}`;
const tick = () => new Promise((r) => setTimeout(r, 0));

/** Stands in for the browser's IntersectionObserver: `near()` brings every watched element into range. */
let watched: Element[] = [];
let notify: ((entries: { isIntersecting: boolean; target: Element }[]) => void) | null = null;
const near = () => notify?.(watched.map((target) => ({ isIntersecting: true, target })));

beforeEach(() => {
  forgetImages();
  call.mockReset();
  watched = [];
  vi.stubGlobal("IntersectionObserver", class {
    constructor(cb: typeof notify) { notify = cb; }
    observe(el: Element) { watched.push(el); }
    unobserve(el: Element) { watched = watched.filter((w) => w !== el); }
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("image references in a host's thread", () => {
  it("parse as the image they stand for, too large ones included", () => {
    expect(imageRef(REF)).toEqual({ thread: "01T", length: PNG.length });
    expect(imageRef(PNG)).toBeNull();
    expect(parseMarkdown(`Look:\n![shot](${REF})`)).toContainEqual({ kind: "image", alt: "shot", src: REF });
    expect(imageRef(`${REF}.900.3201`)).toEqual({ thread: "01T", length: PNG.length, size: { width: 900, height: 3201 } });
    expect(parseMarkdown(`![shot](${REF}.900.3201)`)).toEqual([{ kind: "image", alt: "shot", src: `${REF}.900.3201` }]);
    expect(parseMarkdown(`![big](yoke-image:01T.0.0.${6 * 1024 * 1024 + 1})`)).toEqual([{ kind: "p", inline: [{ kind: "text", text: "Image too large to display." }] }]);
  });

  it("fetch each image once, and again after a failure", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error("gone")).mockResolvedValue(PNG);
    await expect(imageData(REF, "01T", fetch)).rejects.toThrow("gone");
    await tick();
    expect(await imageData(REF, "01T", fetch)).toBe(PNG);
    expect(await imageData(REF, "01T", fetch)).toBe(PNG);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("go back to their data when a message is sent again, only for the thread's own images", async () => {
    const other = `yoke-image:01OTHER.5.0.${PNG.length}`;
    const fetch = vi.fn().mockResolvedValue(PNG);
    const text = `Again:\n![shot](${REF})\nsee ![inline](${REF})\n![theirs](${other})`;
    expect(await inlineImages("01T", text, fetch)).toBe(`Again:\n![shot](${PNG})\nsee ![inline](${REF})\n![theirs](${other})`);
    expect(fetch).toHaveBeenCalledWith(REF);
    expect(await inlineImages("01T", "No pictures.", fetch)).toBe("No pictures.");
  });
});

describe("text leaving the window", () => {
  it("stays as it is, synchronously, when it has no images of the thread", async () => {
    const fetch = vi.fn().mockResolvedValue(PNG);
    expect(withImages("01T", "plain", fetch)).toBe("plain");
    expect(withImages("01OTHER", `![x](${REF})`, fetch)).toBe(`![x](${REF})`);
    expect(await withImages("01T", `![x](${REF}.900.2)`, fetch)).toBe(`![x](${PNG})`);
  });

  it("is copied after its images arrive where the clipboard takes only text", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("ClipboardItem", undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    copyButton(() => Promise.resolve("with picture"), "Copy message").click();
    await tick();
    await tick();
    expect(writeText).toHaveBeenCalledWith("with picture");
  });
});

describe("a message's referenced image", () => {
  it("holds the image's own size while it loads, so nothing moves when it arrives", async () => {
    call.mockResolvedValue(PNG);
    const shown = messageImage(`${REF}.900.3201`, "tall", "01T");
    const img = shown.querySelector("img")!;
    expect(decodeURIComponent(img.getAttribute("src")!)).toBe('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="900" height="3201"/>');
    expect(shown.querySelector(".message-image.loading.sized")).not.toBeNull();
    near();
    await tick();
    expect(img.getAttribute("src")).toBe(PNG);
    expect(shown.querySelector(".sized, .loading")).toBeNull();
  });

  it("is watched from the box it scrolls in once it is on the page, until it leaves", async () => {
    const roots = new Map<Element | null, Set<Element>>();
    vi.stubGlobal("IntersectionObserver", class {
      root: Element | null;
      constructor(_: unknown, options: { root?: Element | null; rootMargin: string }) {
        expect(options.rootMargin).toBe("600px");
        roots.set((this.root = options.root ?? null), new Set());
      }
      observe(el: Element) { roots.get(this.root)!.add(el); }
      unobserve(el: Element) { roots.get(this.root)!.delete(el); }
      disconnect() { roots.delete(this.root); }
    });
    let laidOut = (_: { target: Element }[]) => {};
    vi.stubGlobal("ResizeObserver", class {
      constructor(cb: typeof laidOut) { laidOut = cb; }
      observe() {}
      unobserve() {}
    });
    vi.resetModules();
    const { whenNear } = await import("./components/messageImage");
    const thread = document.createElement("div");
    thread.style.overflowY = "auto";
    const [first, second] = [0, 1].map(() => thread.appendChild(document.createElement("div")));
    for (const el of [first, second]) whenNear(el, () => {});
    expect(roots.get(null)).toEqual(new Set([first, second]));
    document.body.append(thread);
    laidOut([{ target: first }, { target: second }]);
    expect(roots.get(thread)).toEqual(new Set([first, second]));
    expect(roots.get(null)).toEqual(new Set());
    first.remove();
    laidOut([{ target: first }]);
    expect(roots.get(thread)).toEqual(new Set([second]));
    second.remove();
    laidOut([{ target: second }]);
    expect(roots.has(thread)).toBe(false);
    thread.remove();
  });

  it("is fetched only when it comes near the view, then drawn at once on a redraw", async () => {
    call.mockResolvedValue(PNG);
    const first = messageImage(REF, "shot", "01T");
    const img = first.querySelector("img")!;
    expect(img.getAttribute("src")).toBeNull();
    expect(first.querySelector(".message-image.loading")).not.toBeNull();
    expect(call).not.toHaveBeenCalled();

    near();
    await tick();
    expect(call).toHaveBeenCalledWith("chat_image", { id: "01T", reference: REF });
    expect(img.getAttribute("src")).toBe(PNG);
    expect(first.querySelector(".loading")).toBeNull();

    const redrawn = messageImage(REF, "shot", "01T");
    expect(redrawn.querySelector("img")!.getAttribute("src")).toBe(PNG);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("says it couldn't load when the thread no longer has it", async () => {
    call.mockRejectedValue({ kind: "not_found", message: "That image is no longer in this thread." });
    const missing = vi.fn();
    const shown = messageImage(REF, "shot", "01T", undefined, 1, missing);
    near();
    await tick();
    expect(missing).toHaveBeenCalledOnce();
    const button = shown.querySelector<HTMLButtonElement>(".message-image")!;
    expect(button.classList.contains("missing") && button.disabled).toBe(true);
    expect(shown.querySelector("img")!.alt).toBe("shot (couldn't load)");
  });

  it("an inline image still shows straight away", () => {
    expect(messageImage(PNG, "shot", null).querySelector("img")!.getAttribute("src")).toBe(PNG);
    expect(call).not.toHaveBeenCalled();
  });
});
