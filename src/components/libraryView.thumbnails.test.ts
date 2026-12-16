// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const project = { id: "preview-project", name: "Yoke", folder: "/", kitchen: { host: "local", name: "yoke" } };
const pdf = { id: "pdf", kind: "file", title: "Notes.pdf", mime: "application/pdf", size: 4096, excerpt: "", file: "pdf.pdf", added_by: "AD", added_at: 1 };
const attempts = vi.fn().mockRejectedValueOnce({ kind: "stopped", message: "Stopped" }).mockResolvedValue(null);
vi.mock("../app", () => ({
  state: { role: "host" },
  render: vi.fn(),
  call: async (command: string) => {
    if (command === "library_list") return [pdf];
    return command === "library_preview" ? attempts() : null;
  },
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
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
