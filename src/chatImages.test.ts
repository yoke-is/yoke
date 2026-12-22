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

  it("says it couldn't load when the browser can't draw its bytes, embedded or fetched", async () => {
    call.mockResolvedValue(PNG);
    const embedded = "data:image/png;base64,YnJva2Vu", sized = `yoke-image:01T.7.0.${PNG.length}.900.3201`;
    for (const src of [embedded, sized]) {
      const missing = vi.fn();
      const shown = messageImage(src, "shot", "01T", undefined, 1, missing);
      near();
      await tick();
      const img = shown.querySelector("img")!;
      expect(shown.querySelector(".media-caption")!.textContent).toBe("shot");
      img.dispatchEvent(new Event("error"));
      expect(missing).toHaveBeenCalledOnce();
      const button = shown.querySelector<HTMLButtonElement>(".message-image")!;
      expect(button.classList.contains("missing") && button.disabled).toBe(true);
      expect(shown.querySelector(".media-caption")!.textContent).toBe("shot (couldn't load)");
      // It keeps the room its size gave it, so nothing below it moves.
      expect(button.classList.contains("sized")).toBe(src === sized);
      expect(img.getAttribute("src")!.startsWith("data:image/svg+xml,")).toBe(src === sized);
    }
    const unnamed = messageImage("data:image/png;base64,YmFkZGVy", "", null);
    expect(unnamed.querySelector(".media-caption")).toBeNull();
    unnamed.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(unnamed.querySelector(".media-caption")!.textContent).toBe("Image (couldn't load)");
  });

  it("redrawn from a reference, a picture the browser can't draw is flagged at once in the room its size gives it", async () => {
    call.mockResolvedValue(PNG);
    const src = `yoke-image:01T.9.0.${PNG.length}.900.3201`;
    const first = messageImage(src, "shot", "01T");
    near();
    await tick();
    first.querySelector("img")!.dispatchEvent(new Event("error"));
    const missing = vi.fn();
    const redrawn = messageImage(src, "shot", "01T", undefined, 1, missing);
    const button = redrawn.querySelector<HTMLButtonElement>(".message-image.missing.sized")!;
    expect(button.disabled).toBe(true);
    expect(redrawn.querySelector("img")!.getAttribute("src")!.startsWith("data:image/svg+xml,")).toBe(true);
    expect(redrawn.querySelector(".media-caption")!.textContent).toBe("shot (couldn't load)");
    await tick();
    expect(missing).toHaveBeenCalledOnce();
  });

  it("drawn twice, flags each copy the browser can't draw, and any redraw at once", async () => {
    const src = "data:image/png;base64,dHdpY2U=";
    const said = (el: HTMLElement) => el.querySelector(".media-caption")!.textContent;
    const copies = [messageImage(src, "shot", null), messageImage(src, "shot", null)];
    copies.forEach((c) => c.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(copies.map(said)).toEqual(["shot (couldn't load)", "shot (couldn't load)"]);
    const missing = vi.fn();
    const redrawn = messageImage(src, "shot", null, undefined, 1, missing);
    expect(said(redrawn)).toBe("shot (couldn't load)");
    expect(missing).not.toHaveBeenCalled();
    await tick();
    redrawn.querySelector("img")!.dispatchEvent(new Event("error"));
    expect(missing).toHaveBeenCalledOnce();
  });
});
