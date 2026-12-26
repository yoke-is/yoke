// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { decorateMessageReferences, messageReferences, messagePill } from "./messageReference";

it("preserves existing controls and code while decorating multiple prose citations", () => {
  const id = "01M9R1DFEHMFYJGSZP7BT3DPGM";
  const root = document.createElement("div");
  const bead = document.createElement("button");
  bead.className = "bead-pill";
  bead.textContent = "task-1";
  const code = document.createElement("code");
  code.textContent = `Yoke msg ${id}`;
  root.append(`Yoke msg ${id} beside `, bead, ` and Yoke msg ${id}.`, code);
  const show = vi.fn();
  decorateMessageReferences(root, show);
  expect(root.querySelector(".bead-pill")).toBe(bead);
  expect(root.querySelector("code")).toBe(code);
  expect(code.querySelector("button")).toBeNull();
  const pills = [...root.querySelectorAll<HTMLButtonElement>(".msg-pill")];
  expect(pills).toHaveLength(2);
  for (const pill of pills) pill.click();
  expect(show.mock.calls).toEqual([[id], [id]]);
});

it("leaves malformed ids and ordinary prose unchanged", () => {
  const text = "Yoke msg 01M9R1DFEHMFYJGSZP7BT3DPGMI and Yoke msg short; ordinary prose";
  expect(messageReferences(text, vi.fn())).toEqual([text]);
});

it("resolves full msg- ids while leaving malformed tokens and paths unchanged", () => {
  const id = "01M9R1DFEHMFYJGSZP7BT3DPGM";
  const show = vi.fn();
  const parts = messageReferences(`See msg-${id}.`, show);
  const pill = parts.find((part): part is HTMLButtonElement => part instanceof HTMLButtonElement)!;
  expect(pill.textContent).toBe("msg-BT3DPGM");
  pill.click();
  expect(show).toHaveBeenCalledWith(id);
  for (const text of [`xmsg-${id}`, `msg-${id}-extra`, `src/msg-${id}`, "msg-short"]) expect(messageReferences(text, show)).toEqual([text]);
});

it("names a source pill with its visible id and the full reply destination", () => {
  const id = "01M9MAJBPEPKKS6V7RJBGMYF46";
  const pill = messagePill(`${id}#2`, vi.fn());
  expect(pill.getAttribute("aria-label")?.startsWith(pill.textContent!)).toBe(true);
  expect(pill.getAttribute("aria-label")).toContain(id);
  expect(pill.getAttribute("aria-label")).toContain("reply 3");
});

it("opens the reply a citation names, and the message when what follows isn't one", () => {
  const id = "01M9R1DFEHMFYJGSZP7BT3DPGM";
  const show = vi.fn();
  const root = document.createElement("div");
  root.append(...messageReferences(`From Andi, msg-${id}#1. Also msg-${id}#top`, show));
  for (const pill of root.querySelectorAll<HTMLButtonElement>(".msg-pill")) pill.click();
  expect(show.mock.calls).toEqual([[`${id}#1`], [id]]);
  expect(root.textContent).toBe("From Andi, msg-T3DPGM. Also msg-T3DPGM#top".replaceAll("T3DPGM", id.slice(-7)));
});

it("reads a citation the caller left in several text nodes", () => {
  const show = vi.fn();
  const root = document.createElement("div");
  root.append("From Andi, msg-01M9R1DFEHMFYJGSZP7BT3DPGM", "#0", " today");
  decorateMessageReferences(root, show);
  root.querySelector<HTMLButtonElement>(".msg-pill")!.click();
  expect(show).toHaveBeenCalledWith("01M9R1DFEHMFYJGSZP7BT3DPGM#0");
});

it("opens a message read from the project's server", () => {
  const show = vi.fn();
  const [, pill] = messageReferences("From Andi, msg-s-01M9R1DFEHMFYJGSZP7BT3DPGM#1", show);
  (pill as HTMLButtonElement).click();
  expect(show).toHaveBeenCalledWith("s-01M9R1DFEHMFYJGSZP7BT3DPGM#1");
});
