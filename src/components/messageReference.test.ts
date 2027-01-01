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

it.each(["s-01M9R1DFEHMFYJGSZP7BT3DPGM", "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f"])("opens a message read from the project's server (%s)", (id) => {
  const show = vi.fn();
  const root = document.createElement("div");
  root.append(...messageReferences(`From msg-${id}, and Yoke msg ${id}.`, show));
  const pills = root.querySelectorAll<HTMLButtonElement>(".msg-pill");
  for (const pill of pills) pill.click();
  expect(show.mock.calls).toEqual([[id], [id]]);
  for (const text of [`xmsg-${id}`, `msg-${id}-extra`, `src/msg-${id}`, `msg-${id.slice(0, -1)}`]) expect(messageReferences(text, show)).toEqual([text]);
});

it("names a source pill with its visible id and the full reply destination", () => {
  const id = "01M9MAJBPEPKKS6V7RJBGMYF46";
  const pill = messagePill(`${id}#2`, vi.fn());
  expect(pill.getAttribute("aria-label")?.startsWith(pill.textContent!)).toBe(true);
  expect(pill.getAttribute("aria-label")).toContain(id);
  expect(pill.getAttribute("aria-label")).toContain("reply 3");
});
