// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const project = { id: "preview-project", name: "Yoke", folder: "/", kitchen: { host: "local", name: "yoke" } };
const pdf = { id: "pdf", kind: "file", title: "Notes.pdf", mime: "application/pdf", size: 4096, excerpt: "", file: "pdf.pdf", added_by: "AD", added_at: 1, host_added: true };
const roomFile = { ...pdf, id: "room-pdf", file: "room.pdf", title: "Room.pdf", added_by: "Sam", host_added: false };
const attempts = vi.fn();
const roomAttempts = vi.fn().mockResolvedValue(null);
vi.mock("../app", () => ({
  state: { role: "host" },
  render: vi.fn(),
  call: async (command: string, args: { item?: string; requested?: boolean }) => {
    if (command === "library_list") return [pdf, roomFile];
    if (command !== "library_preview") return null;
    return args.item === roomFile.id ? roomAttempts(args) : attempts();
  },
}));

beforeEach(() => {
  vi.resetModules();
  attempts.mockReset().mockRejectedValueOnce({ kind: "stopped", message: "Stopped" }).mockResolvedValue(null);
  roomAttempts.mockClear();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("requires the host to choose Preview for a file from the room", async () => {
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
