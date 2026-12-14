// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const call = vi.fn();
vi.mock("./app", () => ({ call: (...a: unknown[]) => call(...a) }));

import { forgetImages, imageData, imageRef, inlineImages } from "./chatImages";
import { parseMarkdown } from "./markdown";
import { messageImage } from "./components/messageImage";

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
    expect(parseMarkdown(`![big](yoke-image:01T.0.0.${6 * 1024 * 1024 + 1})`)).toEqual([{ kind: "p", inline: [{ kind: "text", text: "Image too large to display." }] }]);
  });

  it("fetch each image once, and again after a failure", async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error("gone")).mockResolvedValue(PNG);
    await expect(imageData(REF, fetch)).rejects.toThrow("gone");
    await tick();
    expect(await imageData(REF, fetch)).toBe(PNG);
    expect(await imageData(REF, fetch)).toBe(PNG);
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

describe("a message's referenced image", () => {
  it("is fetched only when it comes near the view, then drawn at once on a redraw", async () => {
    call.mockResolvedValue(PNG);
    const first = messageImage(REF, "shot");
    const img = first.querySelector("img")!;
    expect(img.getAttribute("src")).toBeNull();
    expect(first.querySelector(".message-image.loading")).not.toBeNull();
    expect(call).not.toHaveBeenCalled();

    near();
    await tick();
    expect(call).toHaveBeenCalledWith("chat_image", { reference: REF });
    expect(img.getAttribute("src")).toBe(PNG);
    expect(first.querySelector(".loading")).toBeNull();

    const redrawn = messageImage(REF, "shot");
    expect(redrawn.querySelector("img")!.getAttribute("src")).toBe(PNG);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("says it couldn't load when the thread no longer has it", async () => {
    call.mockRejectedValue({ kind: "not_found", message: "That image is no longer in this thread." });
    const shown = messageImage(REF, "shot");
    near();
    await tick();
    const button = shown.querySelector<HTMLButtonElement>(".message-image")!;
    expect(button.classList.contains("missing") && button.disabled).toBe(true);
    expect(shown.querySelector("img")!.alt).toBe("shot (couldn't load)");
  });

  it("an inline image still shows straight away", () => {
    expect(messageImage(PNG, "shot").querySelector("img")!.getAttribute("src")).toBe(PNG);
    expect(call).not.toHaveBeenCalled();
  });
});
