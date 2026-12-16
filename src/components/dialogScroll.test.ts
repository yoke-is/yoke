// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const facts = vi.hoisted(() => ({ text: "Guest one" }));
vi.mock("../room", () => ({ prepareInvite: vi.fn(), shareClosed: vi.fn(), roomFacts: () => {
  const el = document.createElement("div");
  el.textContent = facts.text;
  return el;
} }));

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  document.body.replaceChildren();
  facts.text = "Guest one";
});

afterEach(() => vi.unstubAllGlobals());

async function load() {
  const { state } = await import("../app");
  state.projects = [{ id: "p", name: "Project", folder: "/p", kitchen: { host: "local", name: "p" } }];
  state.selected = "p";
  return import("./dialogs");
}

it("retains the Invite scroll container across renders while refreshing room facts", async () => {
  const { openDialog, dialogOverlay } = await load();
  openDialog("invite", "p");
  const first = dialogOverlay()!;
  document.body.append(first);
  facts.text = "Guest one and guest two";
  const next = dialogOverlay()!;
  expect(next).toBe(first);
  expect(next.textContent).toContain("Guest one and guest two");
});

it("creates a fresh Invite dialog after closing and reopening it", async () => {
  const { openDialog, closeDialog, dialogOverlay } = await load();
  openDialog("invite", "p");
  const first = dialogOverlay()!;
  closeDialog();
  expect(dialogOverlay()).toBeNull();
  openDialog("invite", "p");
  expect(dialogOverlay()).not.toBe(first);
});
