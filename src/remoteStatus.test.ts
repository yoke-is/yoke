// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const stored = new Map<string, string>();
const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } };
vi.stubGlobal("localStorage", storage);
const p = { id: "p", name: "Pool House iMac", remote_agent: true, folder: "/p", kitchen: { host: "imac", name: "pool" } };
beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); stored.clear(); });

it("keeps confirmed last-seen history across failures and reloads without losing other Macs", async () => {
  let health = await import("./remoteStatus");
  const at = Date.now() - 60_000;
  health.rememberRemote(p, at);
  health.remoteProblem(p, { kind: "unreachable", message: "No route to host" });
  expect(health.lastSeenRemote(p)).toBe(at);
  vi.resetModules(); health = await import("./remoteStatus");
  health.rememberRemote({ ...p, id: "other" });
  vi.resetModules(); health = await import("./remoteStatus");
  expect(health.lastSeenRemote(p)).toBe(at);
  expect(health.lastSeenRemote({ ...p, kitchen: { ...p.kitchen, host: "changed" } })).toBeUndefined();
});

it("does not invent a sighting from absent, invalid, future or unavailable history", async () => {
  const health = await import("./remoteStatus");
  expect(health.lastSeenRemote(p)).toBeUndefined();
  for (const value of ['{"p:imac":"yesterday"}', '{"p:imac":-1}', JSON.stringify({ "p:imac": Date.now() + 60_000 }), "null", "broken"]) {
    localStorage.setItem("yoke.remote-last-seen", value);
    expect(health.lastSeenRemote(p)).toBeUndefined();
  }
  vi.spyOn(storage, "setItem").mockImplementation(() => { throw Error("unavailable"); });
  const at = Date.now() - 1000;
  expect(() => health.rememberRemote(p, at)).not.toThrow();
  expect(health.lastSeenRemote(p)).toBe(at);
});

it("distinguishes unavailable status and access errors without guessing a sleeping Mac or dead swarm", async () => {
  const { remoteProblem } = await import("./remoteStatus");
  expect(remoteProblem(p, { kind: "unreachable", message: "Permission denied (publickey)" })?.label).toBe("Connection needs attention");
  expect(remoteProblem(p, { kind: "failed", message: "kitchen: permission denied" })?.label).toBe("Swarm unavailable");
  expect(remoteProblem(p, { kind: "unreachable", message: "Connection refused" })?.action).toBe("Check Remote Login on Pool House iMac.");
  for (const message of ["ssh: Could not resolve hostname imac", "Name or service not known", "nodename nor servname provided"]) {
    expect(remoteProblem(p, { kind: "unreachable", message })?.action).toBe("Check the saved address for Pool House iMac.");
  }
  expect(remoteProblem(p, { kind: "parse", message: "authentication token missing in kitchen status" })?.label).toBe("Swarm unavailable");
  expect(remoteProblem(p, { kind: "parse", message: "unexpected JSON" })?.label).toBe("Status unavailable");
  expect(remoteProblem(p, { kitchen_id: "k", agents: [] })?.label).toBe("No agents in swarm");
  expect(remoteProblem(p, { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "exited", active: null }] })).toBeNull();
  expect(remoteProblem({ ...p, remote_agent: false, name: "Site" }, { kind: "unreachable", message: "No route to host" })?.action).toBe("Check that imac is awake and online.");
  expect(remoteProblem(p, "loading")).toBeNull();
});

it("shows the year for older sightings without a repeated live announcement", async () => {
  const { rememberRemote } = await import("./remoteStatus");
  const { remoteProblemNote } = await import("./components/remoteProblem");
  const year = new Date().getFullYear() - 1;
  rememberRemote(p, new Date(year, 0, 2, 12).getTime());
  const note = remoteProblemNote(p, { label: "Mac unreachable", action: "Check the Mac." });
  expect(note.querySelector("time")?.textContent).toContain(String(year));
  expect(note.getAttribute("role")).not.toBe("status");
});
