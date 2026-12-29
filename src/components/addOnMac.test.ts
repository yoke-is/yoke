// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const ipc = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", async (original) => ({ ...(await original<object>()), invoke: ipc }));
import { onRender, render, state } from "../app";
import { closeDialog, dialogOverlay, openAddOnMac, openDialog } from "./dialogs";

const here = { id: "p", name: "Site", folder: "/p", kitchen: { host: "local", name: "p" } };
const mac = { id: "m", name: "Pool House iMac", folder: "/shop", kitchen: { host: "pool.local", name: "w" }, remote_agent: true };
/** A project the person already had in that folder there, which setup reuses. */
const reused = { ...mac, id: "r", name: "Shop", remote_agent: false };
let listed: object[] = [];
let settings = false;
const dialog = () => document.querySelector('[role="dialog"]');
/** Connects a session in the open dialog, and what it then says. */
async function connected(name: string) {
  const form = dialog()!.querySelector<HTMLFormElement>(".session-box form")!;
  form.querySelector("input")!.value = name;
  form.requestSubmit();
  await vi.waitFor(() => expect(form.querySelector(".hire-status")!.textContent).toContain("Connected"));
  return form.querySelector(".hire-status")!.textContent;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  ipc.mockReset();
  ipc.mockImplementation(async (cmd: string) => {
    if (cmd === "list_projects") return listed;
    if (cmd === "session_members") return [];
    if (cmd === "kitchen_status") return { agents: [] };
    return null;
  });
  listed = [here, mac, reused];
  state.projects = [here] as never;
  state.selected = "p";
  settings = false;
  onRender(() => document.body.replaceChildren(...[dialogOverlay(settings)].filter((x) => x !== null)));
  closeDialog();
  document.body.replaceChildren();
});

it("opens on a Mac setup has just saved, at the part asked for", async () => {
  expect(await openAddOnMac("m", "providers")).toBeNull();
  expect(dialog()!.getAttribute("aria-label")).toBe("Connect your Claude Code or Codex subscription on Pool House iMac");
  expect(dialog()!.querySelector(".session-box form")).toBeNull();
  expect(await openAddOnMac("m", "existing")).toBeNull();
  expect(dialog()!.querySelector(".session-box")!.textContent).toContain("A session you run yourself on Pool House iMac");
});

it("opens for a project already kept on that Mac, naming both", async () => {
  expect(await openAddOnMac("r", "existing")).toBeNull();
  expect(dialog()!.getAttribute("aria-label")).toBe("Connect your Claude Code or Codex subscription for Shop on pool.local");
  expect(dialog()!.querySelector(".session-box")!.textContent).toContain("A session you run yourself on pool.local");
  expect(await connected("Dragon")).toContain("Agents in Shop can address it as @Dragon.");
  await openAddOnMac("m", "existing");
  expect(await connected("Dragon")).toContain("Agents on Pool House iMac can address it as @Dragon.");
});

it("says so, opening nothing, for a project that isn't on another Mac or isn't listed", async () => {
  expect(await openAddOnMac("p", "providers")).toContain("couldn't find that Mac");
  expect(await openAddOnMac("gone", "providers")).toContain("couldn't find that Mac");
  expect(dialog()).toBeNull();
});

it("shows over Settings, which pauses a project's own dialogs and keeps them", async () => {
  openDialog("bots", "p");
  const own = dialog();
  expect(own).not.toBeNull();
  settings = true;
  render();
  expect(dialog()).toBeNull();
  settings = false;
  render();
  expect(dialog()).toBe(own);
  settings = true;
  await openAddOnMac("m", "providers");
  expect(dialog()!.getAttribute("aria-label")).toBe("Connect your Claude Code or Codex subscription on Pool House iMac");
});
