// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { decorateMessageReferences, messageReferences } from "./messageReference";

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
