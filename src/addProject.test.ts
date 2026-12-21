// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
vi.mock("./components/toast", () => ({ toast }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
const { state, addProject } = await import("./app");

const site = { id: "site", name: "Site", folder: "/site", kitchen: { host: "local", name: "site" } };
const form = { name: "Sparkle", folder: "/sparkle", host: "local", kitchen: "" };
let finish: (p: unknown) => void = () => {};
let fail: (e: unknown) => void = () => {};

beforeEach(() => {
  invoke.mockReset();
  toast.mockReset();
  invoke.mockImplementation(async (cmd: string) =>
    cmd === "add_project" ? new Promise((r, j) => ((finish = r), (fail = j))) : cmd === "list_projects" || cmd === "ensure_project_swarms" ? [site] : {},
  );
  Object.assign(state, { role: "host", projects: [site], selected: "site", mode: { kind: "add" }, notice: null });
});

it("opens the new project when its form is still on screen", async () => {
  const added = addProject(form, () => true);
  finish({ ...site, id: "sparkle", name: "Sparkle" });
  expect(await added).toBeNull();
  expect([state.selected, state.mode.kind]).toEqual(["sparkle", "view"]);
  expect(toast).not.toHaveBeenCalled();
});

it("leaves a person who went elsewhere where they are, and says when it's added or failed", async () => {
  let added = addProject(form, () => false);
  state.selected = "site";
  Object.assign(state, { mode: { kind: "settings" } });
  finish({ ...site, id: "sparkle", name: "Sparkle" });
  expect(await added).toBeNull();
  expect([state.selected, state.mode.kind]).toEqual(["site", "settings"]);
  expect(toast).toHaveBeenCalledWith("Sparkle was added.");
  added = addProject(form, () => false);
  fail({ kind: "failed", message: "Could not prepare this project's swarm." });
  expect(await added).toMatchObject({ message: "Could not prepare this project's swarm." });
  expect(toast).toHaveBeenLastCalledWith("Couldn't add Sparkle: Could not prepare this project's swarm.");
  added = addProject(form, () => false);
  fail({ kind: "unreachable", message: "can't reach imac: Yoke couldn't confirm that the Mac answering is the one this Mac knows as imac. If it is, connect once in Terminal with `ssh imac` and accept its key, then try again.; the remote project was not added" });
  await added;
  expect(toast).toHaveBeenLastCalledWith("Couldn't add Sparkle: Yoke couldn't confirm it's the right Mac. Add it again and stay on the form to see how to fix that.");
});

it("adds one project at a time: a second add waits for the first", async () => {
  const first = addProject(form, () => false);
  expect(await addProject(form, () => true)).toMatchObject({ kind: "busy" });
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "add_project")).toHaveLength(1);
  finish({ ...site, id: "sparkle", name: "Sparkle" });
  await first;
  const again = addProject({ ...form, name: "Other" }, () => true);
  finish({ ...site, id: "other", name: "Other" });
  expect(await again).toBeNull();
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "add_project")).toHaveLength(2);
});
