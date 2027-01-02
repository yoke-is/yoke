// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import { onRender, state } from "../app";
import { button, focusKeyed } from "../dom";
import { openViewer } from "./attachmentViewer";
import { closeDialog, dialogOverlay, openDialog } from "./dialogs";

const videos = vi.hoisted(() => ({ openedVideoLinks: vi.fn() }));
vi.mock("./videoLinks", () => videos);
vi.mock("../room", () => ({ shareAs: vi.fn(), prepareInvite: vi.fn(), roomFacts: () => document.createElement("div") }));

/** Like the window's render: every redraw builds a new toolbar button, keyed so focus can find it again. */
function draw() {
  const invite = focusKeyed(button("Invite people", () => openDialog("invite", "p"), "bar-act"), "bar-invite");
  document.body.replaceChildren(invite, ...[dialogOverlay()].filter((x) => x !== null));
}

const shown = () => document.querySelector<HTMLButtonElement>(".bar-act")!;

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  state.projects = [{ id: "p", name: "Project", folder: "/p", kitchen: { host: "local", name: "p" } }] as never;
  state.selected = "p";
  onRender(draw);
  closeDialog();
  draw();
});

it("gives focus back to the button that opened the dialog, though a redraw replaced it", () => {
  shown().focus();
  shown().click();
  const opener = shown();
  expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  draw();
  expect(shown()).not.toBe(opener);
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(shown());
});

it("reads the project's shared videos again each time Share opens", () => {
  videos.openedVideoLinks.mockClear();
  for (const _ of [1, 2]) {
    shown().click();
    closeDialog();
  }
  expect(videos.openedVideoLinks.mock.calls).toEqual([["p"], ["p"]]);
});

it("leaves focus alone when what closed the dialog moved it on purpose", () => {
  shown().focus();
  shown().click();
  const elsewhere = document.createElement("input");
  document.body.append(elsewhere);
  elsewhere.focus();
  onRender(() => { draw(); document.body.append(elsewhere); elsewhere.focus(); });
  closeDialog();
  expect(document.activeElement).toBe(elsewhere);
});

it("Escape closes a picture opened from the dialog first, then the dialog", () => {
  shown().click();
  const picture = button("Enlarge", () => {});
  document.querySelector('[aria-modal="true"]')!.append(picture);
  openViewer({ name: "Totals.png", picture: "data:image/png;base64,iVBORw0KGgo=" }, picture);
  const escape = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
  escape();
  expect(document.querySelector(".image-scrim")).toBeNull();
  expect(document.querySelector(".whats-new.dialog")).not.toBeNull();
  escape();
  expect(document.querySelector(".whats-new.dialog")).toBeNull();
});
