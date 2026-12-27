// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h } from "../dom";
import type { Project } from "../logic";
import { openViewer, useViewerBackend } from "./attachmentViewer";
import { attachmentTile } from "./attachmentTile";
import { openChatScreenshot } from "./chatScreenshot";
import { messageImage } from "./messageImage";

const fetched = vi.hoisted(() => new Map<string, { resolve: (data: string) => void; reject: (e: Error) => void }>());
vi.mock("../app", () => ({ call: vi.fn((_: string, a: { reference?: string }) => new Promise((resolve, reject) => fetched.set(JSON.stringify(a), { resolve, reject }))), render: vi.fn(), state: { projects: [], selected: "p" }, selectedProject: () => ({ id: "p", name: "P", folder: "/p" }) }));
vi.mock("../drag/popover", () => ({ openPopover: vi.fn() }));
vi.mock("../drag/questionImage", () => ({ attachQuestionImage: vi.fn() }));
vi.mock("../drag/selection", () => ({ contextBlock: vi.fn() }));
let finish = (_picture?: string) => {};
vi.mock("./viewerAnnotation", () => ({ createViewerAnnotation: (_: unknown, done: typeof finish) => { finish = done; return { el: document.createElement("div"), mount: () => {}, dispose: () => {}, changed: () => false, keepsEscape: () => false }; } }));
// Nothing comes near the view by itself.
vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });

const png = (n: number) => `data:image/png;base64,${btoa(`picture${n}`)}`;
const message = (...pictures: HTMLElement[]) => document.body.appendChild(h("div", { class: "msg" }, ...pictures));
const shot = (n: number) => messageImage(png(n), `${n}.png`, "p");
const press = (key: string, more = {}) => {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...more });
  document.activeElement!.dispatchEvent(e);
  return e;
};
const dialog = () => document.querySelector<HTMLElement>(".image-dialog");
const question = () => document.querySelector<HTMLElement>("dialog.confirm-dialog");
const now = () => [dialog()?.getAttribute("aria-label"), dialog()?.querySelector(".viewer-count")?.textContent];
const arrow = (way: "previous" | "next") => dialog()!.querySelector<HTMLButtonElement>(`.viewer-step.${way}`)!;
const open = (el: HTMLElement, n: number) => el.querySelectorAll<HTMLElement>(".message-image, .attach-open")[n].click();

beforeEach(() => useViewerBackend(async () => ({ call: (async () => []) as never, host: true })));
afterEach(() => {
  for (let i = 0; dialog() && i < 9; i++) {
    press("Escape");
    question()?.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!.click();
  }
  document.body.replaceChildren();
  fetched.clear();
});

it("goes between a message's pictures with the keys and the arrows, and stops at each end", () => {
  const msg = message(shot(1), shot(2), shot(3));
  message(shot(4));
  open(msg, 1);
  expect(now()).toEqual(["2.png", "2 of 3"]);
  expect(press("ArrowRight").defaultPrevented).toBe(true);
  expect(now()).toEqual(["3.png", "3 of 3"]);
  expect([arrow("previous").hidden, arrow("next").hidden]).toEqual([false, true]);
  press("ArrowRight");
  expect(now()).toEqual(["3.png", "3 of 3"]);
  arrow("previous").focus();
  arrow("previous").click();
  expect(now()).toEqual(["2.png", "2 of 3"]);
  expect(document.activeElement).toBe(arrow("previous"));
  document.activeElement!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  expect(now()).toEqual(["1.png", "1 of 3"]);
  // That arrow is gone at the first picture, so Close has the focus.
  expect(document.activeElement?.textContent).toBe("Close");
  expect(document.querySelectorAll(".image-scrim")).toHaveLength(1);
  press("Escape");
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(msg.querySelectorAll(".message-image")[0]);
});

it("offers no arrows for a picture alone, a quoted one, or an area selected in the window", () => {
  open(message(shot(1)), 0);
  expect(dialog()!.querySelector(".viewer-step, .viewer-count")).toBeNull();
  expect(press("ArrowRight").defaultPrevented).toBe(false);
  press("Escape");
  const quoting = message(h("div", { class: "reply-quote-media" }, shot(1)), shot(2), shot(3));
  open(quoting, 0);
  expect(now()).toEqual(["1.png", undefined]);
  press("Escape");
  open(quoting, 1);
  expect(now()).toEqual(["2.png", "1 of 2"]);
  press("Escape");
  openViewer({ name: "Selection", picture: png(9) }, quoting);
  expect(now()).toEqual(["Selection", undefined]);
});

it("keeps a caption typed for one picture, where the keys move the caret", () => {
  open(message(shot(1), shot(2)), 0);
  dialog()!.querySelector<HTMLElement>('[aria-label="Share"]')!.click();
  const caption = dialog()!.querySelector("textarea")!;
  caption.focus();
  caption.value = "Look at this";
  expect(press("ArrowRight").defaultPrevented).toBe(false);
  expect(press("ArrowRight", { metaKey: true }).defaultPrevented).toBe(false);
  expect(now()[0]).toBe("1.png");
  arrow("next").click();
  expect(now()[0]).toBe("2.png");
  press("ArrowLeft");
  expect(dialog()!.querySelector("textarea")).toBe(caption);
  expect(caption.value).toBe("Look at this");
});

it("leaves the keys to the editor while annotating, and keeps the annotated picture when stepping away", () => {
  const msg = message(shot(1), shot(2));
  const actions = { copy: vi.fn(), download: vi.fn(), chat: vi.fn() };
  openViewer({ name: "1.png", picture: png(1) }, msg.querySelector<HTMLElement>(".message-image"), actions);
  dialog()!.querySelector<HTMLElement>('[aria-label="Annotate"]')!.click();
  expect(press("ArrowRight").defaultPrevented).toBe(false);
  expect(now()).toEqual(["1.png", "1 of 2"]);
  finish(png(7));
  press("ArrowRight");
  expect(now()).toEqual(["2.png", "2 of 2"]);
  press("ArrowLeft");
  expect(dialog()!.querySelector("img")!.getAttribute("src")).toBe(png(7));
});

it("asks before closing over a picture annotated and then stepped away from, and the keys stay with the question", () => {
  const msg = message(shot(1), shot(2), shot(3));
  openViewer({ name: "1.png", picture: png(1) }, msg.querySelector<HTMLElement>(".message-image"), { copy: vi.fn(), download: vi.fn(), chat: vi.fn() });
  dialog()!.querySelector<HTMLElement>('[aria-label="Annotate"]')!.click();
  finish(png(7));
  press("ArrowRight");
  press("Escape");
  expect(question()?.querySelector("h2")?.textContent).toBe("Discard your work on another picture?");
  expect(press("ArrowRight").defaultPrevented).toBe(false);
  expect(now()).toEqual(["2.png", "2 of 3"]);
  question()!.querySelector<HTMLButtonElement>(".confirm-dialog-cancel")!.click();
  press("ArrowLeft");
  expect(dialog()!.querySelector("img")!.getAttribute("src")).toBe(png(7));
  press("ArrowRight");
  press("Escape");
  question()!.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!.click();
  expect([dialog(), question()]).toEqual([null, null]);
});

it("says so when closing loses work on the picture on screen and on one stepped away from", () => {
  const msg = message(shot(1), shot(2));
  openViewer({ name: "1.png", picture: png(1) }, msg.querySelector<HTMLElement>(".message-image"), { copy: vi.fn(), download: vi.fn(), chat: vi.fn() });
  dialog()!.querySelector<HTMLElement>('[aria-label="Annotate"]')!.click();
  finish(png(7));
  press("ArrowRight");
  const caption = dialog()!.querySelector("textarea")!;
  caption.value = "Look at this";
  caption.dispatchEvent(new Event("input", { bubbles: true }));
  press("Escape");
  expect(question()?.querySelector("h2")?.textContent).toBe("Discard your work on these pictures?");
});

it("doesn't open a picture that arrives while it asks about an annotated one", async () => {
  const msg = message(shot(1), messageImage(ref(9), "far.png", "p"));
  openViewer({ name: "1.png", picture: png(1) }, msg.querySelector<HTMLElement>(".message-image"), { copy: vi.fn(), download: vi.fn(), chat: vi.fn() });
  dialog()!.querySelector<HTMLElement>('[aria-label="Annotate"]')!.click();
  finish(png(7));
  press("ArrowRight");
  press("Escape");
  expect(question()).not.toBeNull();
  await arrive(9, png(2));
  expect(now()).toEqual(["1.png", "1 of 2"]);
  question()!.querySelector<HTMLButtonElement>(".confirm-dialog-yes")!.click();
  expect(dialog()).toBeNull();
});

it("goes from a picture to a PDF beside it, and Tab reaches the arrows", () => {
  const strip = message(attachmentTile({ name: "a.png", picture: png(1), pdf: false }), attachmentTile({ name: "deck.pdf", picture: png(2), pdf: true }));
  open(strip, 0);
  press("ArrowRight");
  expect(dialog()!.classList.contains("pdf")).toBe(true);
  expect(now()).toEqual(["deck.pdf", "2 of 2"]);
  const stops = [0, 1, 2].map(() => { press("Tab"); return document.activeElement!.className; });
  expect(stops).toEqual(["viewer-step previous", "viewer-pages", "btn viewer-close"]);
});

it("offers Edit sketch on a sketch beside a picture, and leaves the pictures when it is pressed", () => {
  const edit = vi.fn(() => expect(dialog()).toBeNull());
  const msg = message(shot(1), attachmentTile({ name: "Sketch.png", picture: png(2), pdf: false, edit }));
  open(msg, 0);
  const edits = () => dialog()!.querySelector<HTMLButtonElement>(".viewer-edit");
  expect(edits()).toBeNull();
  press("ArrowRight");
  expect(now()).toEqual(["Sketch.png", "2 of 2"]);
  edits()!.focus();
  const order = [0, 1].map(() => { press("Tab"); return document.activeElement?.getAttribute("aria-label"); });
  expect(order).toEqual(["Close image", "Previous"]);
  edits()!.click();
  expect(edit).toHaveBeenCalledOnce();
  expect(press("ArrowLeft").defaultPrevented).toBe(false);
  expect(dialog()).toBeNull();
  open(msg, 0);
  expect(now()).toEqual(["1.png", "1 of 2"]);
});

const ref = (n: number) => `yoke-image:p.${n}.0.10`;
const arrive = async (n: number, data: string | null) => {
  await vi.waitFor(() => expect([...fetched.keys()].some((k) => k.includes(ref(n)))).toBe(true));
  const [, f] = [...fetched].find(([k]) => k.includes(ref(n)))!;
  if (data) f.resolve(data);
  else f.reject(new Error("gone"));
  await new Promise((r) => setTimeout(r, 0));
};

it("waits for a picture not fetched yet with the one before it still shown", async () => {
  open(message(shot(1), messageImage(ref(1), "far.png", "p"), shot(3)), 0);
  press("ArrowRight");
  expect(now()).toEqual(["1.png", "1 of 3"]);
  await arrive(1, png(2));
  expect(now()).toEqual(["far.png", "2 of 3"]);
  expect(dialog()!.querySelector("img")!.getAttribute("src")).toBe(png(2));
});

it("passes over a picture that can't be shown, and counts without it", async () => {
  open(message(shot(1), messageImage(ref(2), "gone.png", "p"), shot(3)), 0);
  press("ArrowRight");
  await arrive(2, null);
  expect(now()).toEqual(["3.png", "2 of 2"]);
});

it("doesn't open a picture that arrives after the viewer closed, and opens it when pressed", async () => {
  const msg = message(shot(1), messageImage(ref(3), "late.png", "p"));
  open(msg, 0);
  press("ArrowRight");
  press("Escape");
  await arrive(3, png(2));
  expect(dialog()).toBeNull();
  open(msg, 1);
  expect(now()).toEqual(["late.png", "2 of 2"]);
});

it("opens nothing after closing, though a step to a picture still on its way was pressed twice or left", async () => {
  const msg = message(shot(1), shot(2), messageImage(ref(4), "far.png", "p"));
  open(msg, 1);
  press("ArrowRight");
  press("ArrowRight");
  press("Escape");
  await arrive(4, png(3));
  expect(dialog()).toBeNull();
  const again = message(shot(1), shot(2), messageImage(ref(5), "far.png", "p"));
  open(again, 1);
  press("ArrowRight");
  press("ArrowLeft");
  press("Escape");
  await arrive(5, png(3));
  expect(dialog()).toBeNull();
});

it("stays on a picture whose caption or annotation was begun while the next one was on its way", async () => {
  open(message(shot(1), messageImage(ref(6), "far.png", "p")), 0);
  press("ArrowRight");
  dialog()!.querySelector("textarea")!.dispatchEvent(new Event("input", { bubbles: true }));
  await arrive(6, png(2));
  expect(now()).toEqual(["1.png", "1 of 2"]);
  press("Escape");
  const msg = message(shot(1), messageImage(ref(7), "far.png", "p"));
  openViewer({ name: "1.png", picture: png(1) }, msg.querySelector<HTMLElement>(".message-image"), { copy: vi.fn(), download: vi.fn(), chat: vi.fn() });
  press("ArrowRight");
  dialog()!.querySelector<HTMLElement>('[aria-label="Annotate"]')!.click();
  await arrive(7, png(2));
  expect(now()).toEqual(["1.png", "1 of 2"]);
  finish();
});

it("stays on a picture whose Share was opened while the next one was on its way", async () => {
  open(message(shot(1), messageImage(ref(8), "far.png", "p")), 0);
  press("ArrowRight");
  dialog()!.querySelector<HTMLElement>('[aria-label="Share"]')!.click();
  await arrive(8, png(2));
  expect(now()).toEqual(["1.png", "1 of 2"]);
  expect(dialog()!.querySelector<HTMLElement>(".viewer-share-options")!.hidden).toBe(false);
  press("Escape");
});

describe("a captured screenshot the room keeps as a JPEG", () => {
  let decoded = { resolve: () => {}, reject: (_: Error) => {} };
  const strip = () => {
    const project = { id: "p", name: "P", folder: "/p" } as Project;
    return message(shot(1), attachmentTile({
      name: "Screenshot.png", picture: "data:image/jpeg;base64,anBlZw==", pdf: false,
      view: (image, opener, step) => openChatScreenshot(project, "m1", image, opener, step),
    }), shot(3));
  };
  const settle = () => new Promise((r) => setTimeout(r, 0));
  beforeEach(() => {
    vi.spyOn(HTMLImageElement.prototype, "decode").mockImplementation(() => new Promise<void>((resolve, reject) => { decoded = { resolve, reject }; }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(png(5));
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("opens with its own actions once it is converted", async () => {
    open(strip(), 0);
    press("ArrowRight");
    expect(now()).toEqual(["1.png", "1 of 3"]);
    decoded.resolve();
    await settle();
    expect(now()).toEqual(["Screenshot.png", "2 of 3"]);
    expect(dialog()!.querySelector('[aria-label="Annotate"]')).not.toBeNull();
  });

  it("doesn't open when the viewer closed first", async () => {
    open(strip(), 0);
    press("ArrowRight");
    press("Escape");
    decoded.resolve();
    await settle();
    expect(dialog()).toBeNull();
  });

  it("leaves the present picture up when it can't be converted, and can be tried again", async () => {
    open(strip(), 0);
    press("ArrowRight");
    decoded.reject(new Error("bad picture"));
    await settle();
    expect(now()).toEqual(["1.png", "1 of 3"]);
    press("ArrowRight");
    decoded.resolve();
    await settle();
    expect(now()).toEqual(["Screenshot.png", "2 of 3"]);
  });
});

it("goes on loading a PDF's pages after a step away and back before the first ones came", async () => {
  let give = (_: unknown) => {};
  let watched = 0;
  vi.stubGlobal("IntersectionObserver", class { observe(el: Element) { if (el.matches(".viewer-more")) watched++; } unobserve() {} disconnect() {} });
  useViewerBackend(async () => ({ call: (() => new Promise((r) => (give = r))) as never, host: true }));
  open(message(attachmentTile({ name: "deck.pdf", picture: png(1), pdf: true, path: "/tmp/deck.pdf" }), attachmentTile({ name: "a.png", picture: png(2), pdf: false })), 0);
  await new Promise((r) => setTimeout(r, 0));
  press("ArrowRight");
  give({ total: 9, pages: [1, 2, 3, 4].map(png) });
  await new Promise((r) => setTimeout(r, 0));
  expect(watched).toBe(1);
  press("ArrowLeft");
  expect(dialog()!.querySelector(".viewer-detail")!.textContent).toBe("PDF · 9 pages");
  expect(dialog()!.querySelectorAll(".viewer-pages img")).toHaveLength(4);
  expect(dialog()!.querySelector(".viewer-more")).not.toBeNull();
});
