// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { taskMediaGrid } from "./taskMedia";

const key = "01M9MAJBPEPKKS6V7RJBGMYF46#2";
const image = { kind: "image" as const, src: "data:image/png;base64,YQ==", alt: "Option A" };
const access = () => ({ guest: false, running: () => true, open: vi.fn(async () => {}), frame: vi.fn(async () => ""), show: vi.fn() });

it.each(["Sam", undefined])("puts the exact source reply pill between image and caption (author: %s)", (author) => {
  const io = access();
  const grid = taskMediaGrid([{ ...image, source: { task: "demo-1", message: key, author } }], "p", io)!;
  const media = grid.querySelector(".message-media")!;
  const pill = media.querySelector<HTMLButtonElement>(".msg-pill")!;
  expect(pill).not.toBeNull();
  expect(pill.textContent).toBe("msg-BGMYF46");
  expect(pill.previousElementSibling?.classList.contains("message-image")).toBe(true);
  expect(pill.nextElementSibling?.classList.contains("media-caption")).toBe(true);
  expect(pill.title).toContain(key.split("#")[0]);
  expect(pill.getAttribute("aria-label")?.startsWith(pill.textContent!)).toBe(true);
  if (author) expect(pill.title).toContain(author);
  expect(grid.querySelector(".media-source")).toBeNull();
  pill.click();
  expect(io.show).toHaveBeenCalledExactlyOnceWith(key);
});

it("does not invent a message link for task-only media or a view without chat access", () => {
  const io = access();
  expect(taskMediaGrid([image], "p", io)!.querySelector(".msg-pill")).toBeNull();
  expect(taskMediaGrid([{ ...image, source: { task: "demo-1", message: key } }], "p", { ...io, show: undefined })!.querySelector(".msg-pill")).toBeNull();
});
