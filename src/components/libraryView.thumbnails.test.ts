// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const project = { id: "preview-project", name: "Yoke", folder: "/", kitchen: { host: "local", name: "yoke" } };
const pdf = { id: "pdf", kind: "file", title: "Notes.pdf", mime: "application/pdf", size: 4096, excerpt: "", file: "pdf.pdf", added_by: "AD", added_at: 1, host_added: true };
const roomFile = { ...pdf, id: "room-pdf", file: "room.pdf", title: "Room.pdf", added_by: "Sam", host_added: false };
const roomImage = { ...roomFile, id: "room-image", file: "room.png", title: "Room.png", mime: "image/png" };
const PICTURE = "data:image/png;base64,iVBORw0KGgo=";
let items: unknown[];
const attempts = vi.fn();
const roomAttempts = vi.fn().mockResolvedValue(null);
vi.mock("../app", () => ({
  state: { role: "host" },
  render: vi.fn(),
  call: async (command: string, args: { item?: string; requested?: boolean }) => {
    if (command === "library_list") return items;
    if (command !== "library_preview") return null;
    return args.item !== pdf.id ? roomAttempts(args) : attempts();
  },
}));

beforeEach(() => {
  vi.resetModules();
  attempts.mockReset().mockRejectedValueOnce({ kind: "stopped", message: "Stopped" }).mockResolvedValue(null);
  roomAttempts.mockReset().mockResolvedValue(null);
  items = [pdf, roomFile];
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("requires the host to choose Preview for a PDF from the room", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const { libraryView } = await import("./libraryView");
  document.body.replaceChildren(libraryView(project));
  await new Promise((resolve) => setTimeout(resolve, 0));
  document.body.replaceChildren(libraryView(project));
  expect(roomAttempts).not.toHaveBeenCalled();
  const preview = document.querySelector<HTMLButtonElement>('[data-item="room-pdf"] .lib-preview button');
  expect(preview?.textContent).toBe("Preview");
  preview!.click();
  await vi.waitFor(() => expect(roomAttempts).toHaveBeenCalledExactlyOnceWith({ id: project.id, item: roomFile.id, requested: true }));
});

it("keeps a cached preview when the card is drawn before attachment", async () => {
  const picture = "data:image/png;base64,iVBORw0KGgo=";
  attempts.mockReset().mockResolvedValue(picture);
  let entries!: IntersectionObserverCallback;
  const observer = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() } as unknown as IntersectionObserver;
  vi.stubGlobal("IntersectionObserver", function (callback: IntersectionObserverCallback) {
    entries = callback;
    return observer;
  });
  const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
  try {
    const { libraryView } = await import("./libraryView");
    document.body.replaceChildren(libraryView(project));
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.body.replaceChildren(libraryView(project));
    const target = document.querySelector('[data-item="pdf"] .lib-preview');
    entries([{ target, isIntersecting: true } as IntersectionObserverEntry], observer);
    await vi.waitFor(() => expect(target!.querySelector("img")?.src).toBe(picture));
    const next = libraryView(project);
    await new Promise((resolve) => setTimeout(resolve, 0));
    document.body.replaceChildren(next);
    expect(next.querySelector('[data-item="pdf"] img')?.getAttribute("src")).toBe(picture);
    expect(attempts).toHaveBeenCalledTimes(1);
  } finally {
    decode.mockRestore();
  }
});

it("retries an interrupted visible thumbnail but remembers an unavailable thumbnail", async () => {
  let entries: IntersectionObserverCallback;
  const observer = {
    observe: vi.fn(),
    unobserve: vi.fn(),
    disconnect: vi.fn(),
  } as unknown as IntersectionObserver;
  vi.stubGlobal("IntersectionObserver", function (callback: IntersectionObserverCallback) {
    entries = callback;
    return observer;
  });
  const { libraryView } = await import("./libraryView");
  const draw = () => document.body.replaceChildren(libraryView(project));
  const reveal = async () => {
    draw();
    const target = document.querySelector(".lib-preview.thumbnail");
    expect(target).not.toBeNull();
    entries([{ target, isIntersecting: true } as IntersectionObserverEntry], observer);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(target!.classList.contains("none")).toBe(true);
  };
  draw();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await reveal();
  expect(attempts).toHaveBeenCalledTimes(1);
  await reveal();
  expect(attempts).toHaveBeenCalledTimes(2);
  await reveal();
  expect(attempts).toHaveBeenCalledTimes(2);
});

/** The Library with only `item`, and `see`, which brings its card into view. */
async function openWith(item: object) {
  items = [item];
  let entries!: IntersectionObserverCallback;
  const observer = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() } as unknown as IntersectionObserver;
  vi.stubGlobal("IntersectionObserver", function (callback: IntersectionObserverCallback) {
    entries = callback;
    return observer;
  });
  vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue();
  const { libraryView } = await import("./libraryView");
  const draw = (p = project) => document.body.replaceChildren(libraryView(p));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const box = () => document.querySelector(".lib-preview")!;
  draw();
  await settle();
  draw();
  const see = async () => {
    entries([{ target: box(), isIntersecting: true } as unknown as IntersectionObserverEntry], observer);
    await settle();
  };
  return { draw, settle, box, see };
}

it.each([["shared", false], ["older, with no recorded origin,", undefined]])("shows a %s image as its card comes into view, with no Preview button", async (_, host_added) => {
  roomAttempts.mockResolvedValue(PICTURE);
  const { draw, settle, box, see } = await openWith({ ...roomImage, host_added });
  expect(box().querySelector("button")).toBeNull();
  expect(roomAttempts).not.toHaveBeenCalled();
  await see();
  expect(roomAttempts).toHaveBeenCalledExactlyOnceWith({ id: project.id, item: roomImage.id, requested: false });
  expect(box().querySelector("img")?.getAttribute("src")).toBe(PICTURE);
  // Leaving and coming back reads nothing again; another project's item with the same id does.
  document.body.replaceChildren();
  draw();
  await settle();
  expect(box().querySelector("img")?.getAttribute("src")).toBe(PICTURE);
  expect(roomAttempts).toHaveBeenCalledTimes(1);
  const other = { ...project, id: "other-project" };
  draw(other);
  await settle();
  draw(other);
  expect(box().querySelector("img")).toBeNull();
});

it("offers Preview for a shared image that couldn't be shown on its own, until that fails too", async () => {
  const { draw, settle, box, see } = await openWith(roomImage);
  await see();
  const offered = () => box().querySelector<HTMLButtonElement>("button");
  expect(offered()?.getAttribute("aria-label")).toBe("Preview Room.png");
  draw();
  expect(offered()).not.toBeNull();
  offered()!.click();
  await settle();
  expect(roomAttempts).toHaveBeenLastCalledWith({ id: project.id, item: roomImage.id, requested: true });
  expect(offered()).toBeNull();
  draw();
  expect(offered()).toBeNull();
  expect(roomAttempts).toHaveBeenCalledTimes(2);
});

it("draws a shared image on a tile unasked, and never puts a button in it", async () => {
  await openWith(roomImage);
  vi.stubGlobal("IntersectionObserver", undefined);
  const { libraryTile } = await import("./libraryView");
  const tile = libraryTile(project as never, roomImage as never);
  await vi.waitFor(() => expect(roomAttempts).toHaveBeenCalledTimes(1));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(tile.querySelector("button")).toBeNull();
  libraryTile(project as never, roomFile as never);
  expect(roomAttempts).toHaveBeenCalledTimes(1);
});
