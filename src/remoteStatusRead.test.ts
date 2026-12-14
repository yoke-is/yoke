// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./chat", () => ({ ensureBeadIds: vi.fn(), loadThreads: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
const stored = new Map<string, string>();
const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } };
vi.stubGlobal("localStorage", storage);
const p = { id: "p", name: "Pool House iMac", folder: "/p", kitchen: { host: "imac", name: "pool" } };
const healthy = { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "busy", active: null }] };
beforeEach(() => { vi.resetModules(); invoke.mockReset(); stored.clear(); });

it("timestamps accepted background reads but never timestamps an error", async () => {
  const { state, statusWriter } = await import("./app");
  const { lastSeenRemote } = await import("./remoteStatus");
  state.projects = [p];
  statusWriter(p.id)(healthy);
  const seen = lastSeenRemote(p);
  expect(seen).toBeTypeOf("number");
  statusWriter(p.id)({ kind: "unreachable", message: "No route to host" });
  expect(lastSeenRemote(p)).toBe(seen);
});

it("drops late background successes and failures after a newer selected-project refresh", async () => {
  const { state, statusWriter, refreshProject } = await import("./app");
  const { lastSeenRemote } = await import("./remoteStatus");
  state.projects = [p];
  const late = statusWriter(p.id);
  invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "kitchen_status") throw { kind: "unreachable", message: "No route to host" };
    if (cmd === "list_projects") return [p];
    return false;
  });
  await refreshProject(p.id);
  late(healthy);
  expect(lastSeenRemote(p)).toBeUndefined();
  expect(state.status.get(p.id)).toEqual({ kind: "unreachable", message: "No route to host" });
  late({ kind: "failed", message: "old error" });
  expect(state.status.get(p.id)).toEqual({ kind: "unreachable", message: "No route to host" });
  invoke.mockImplementation(async (cmd: string) => cmd === "kitchen_status" ? healthy : cmd === "list_projects" ? [p] : false);
  await refreshProject(p.id);
  expect(lastSeenRemote(p)).toBeTypeOf("number");
});
