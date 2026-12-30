// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const stored = new Map<string, string>();
const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); } };
vi.stubGlobal("localStorage", storage);
const p = { id: "p", name: "Sunroom iMac", remote_agent: true, folder: "/p", kitchen: { host: "imac", name: "sunroom" } };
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

it.each([
  ["Permission denied (publickey)", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Permission denied (gssapi-keyex,gssapi-with-mic,publickey)", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Permission denied (hostbased)", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Permission denied (password)", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Permission denied (keyboard-interactive)", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Permission denied, please try again.", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Too many authentication failures", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Authentication failed", "Connection needs attention", "Check the account name, this Mac's SSH key and Remote Login access on {host}.", "unreachable"],
  ["Host key verification failed", "Mac identity unverified", "Verify the identity of {host} before reconnecting.", "unreachable"],
  ["REMOTE HOST IDENTIFICATION HAS CHANGED!", "Mac identity unverified", "Verify the identity of {host} before reconnecting.", "unreachable"],
  // Yoke's own wording for ssh's host key refusal (bridge.rs host_key_unconfirmed).
  ["box: Yoke couldn't confirm that the Mac answering is the one this Mac knows as box. If it is, connect once in Terminal with `ssh -o HostKeyAlias=box box.local` and accept its key, then try again.", "Mac identity unverified", "Verify the identity of {host} before reconnecting.", "unreachable"],
  ['Load key "/Users/me/.ssh/key": Permission denied', "SSH access unavailable", "Check SSH access on this Mac.", "unreachable"],
  ['Load key "/Users/me/.ssh/key": invalid format', "SSH access unavailable", "Check SSH access on this Mac.", "unreachable"],
  ["Bad owner or permissions on ~/.ssh/config", "SSH access unavailable", "Check SSH access on this Mac.", "unreachable"],
  ["UNPROTECTED PRIVATE KEY FILE!", "SSH access unavailable", "Check SSH access on this Mac.", "unreachable"],
  ['Load key key: Permission denied\nuser@host: Permission denied (publickey)', "SSH access unavailable", "Check SSH access on this Mac.", "unreachable"],
  ["An unrecognized SSH failure", "Connection unavailable", "Check SSH access from this Mac to {host}.", "unreachable"],
  ["Permission denied", "Connection unavailable", "Check SSH access from this Mac to {host}.", "unreachable"],
  ["Connection refused", "Connection unavailable", "Check Remote Login on {host}.", "unreachable"],
  ["ssh: Could not resolve hostname imac", "Address not found", "Check the saved address for {host}.", "unreachable"],
  ["Name or service not known", "Address not found", "Check the saved address for {host}.", "unreachable"],
  ["nodename nor servname provided", "Address not found", "Check the saved address for {host}.", "unreachable"],
  ["mini: ssh: Could not resolve hostname mini.local: nodename nor servname provided, or not known. This Mac may be on another network than mini: connect both to the same network, or turn on Tailscale on both Macs", "Address not found", "This Mac may be on another network than {host}. Join the same network, or turn on Tailscale on both Macs.", "unreachable"],
  ["mini: ssh: Could not resolve hostname mini.local: nodename nor servname provided, or not known. This Mac may be on another network than mini, and mini isn't online on your tailnet: check that it's awake and signed in to Tailscale", "Address not found", "This Mac may be on another network. Check that {host} is awake and signed in to Tailscale.", "unreachable"],
  ["No route to host", "Offline · Mac unreachable", "Check that {host} is awake and online.", "unreachable"],
  ["kitchen: permission denied", "Swarm unavailable", "Check the swarm on {host}.", "failed"],
  ["authentication token missing in kitchen status", "Swarm unavailable", "Check the swarm on {host}.", "parse"],
  ["unexpected JSON", "Status unavailable", "Check Yoke on {host}.", "parse"],
  ["status timed out", "Connection timed out", "Check that {host} is awake and online.", "timeout"],
])("classifies %s as %s with one concrete action", async (message, label, action, kind) => {
  const { remoteProblem } = await import("./remoteStatus");
  for (const remote_agent of [true, false]) {
    const project = { ...p, remote_agent, name: remote_agent ? p.name : "Site" };
    const host = remote_agent ? p.name : p.kitchen.host;
    expect(remoteProblem(project, { kind, message })).toMatchObject({ label, action: action.replace("{host}", host) });
  }
});

it.each([
  ["missing_tool", "tool not found: kitchen on imac", "Swarm unavailable"],
  ["failed", "command failed: kitchen status on imac: supervisor unavailable: kitchen yoke is not open", "Swarm unavailable"],
  ["failed", "command failed: no swarm named pool", "Swarm unavailable"],
  ["failed", "command failed: connect to /tmp/k.socket: Resource temporarily unavailable (os error 35)", "Swarm unavailable"],
  ["parse", "unexpected output: expected value at line 1 column 1", "Status unavailable"],
])("shows the error behind a %s status (%s) and when status was last read", async (kind, message, label) => {
  const { rememberRemote, remoteProblem } = await import("./remoteStatus");
  const { remoteProblemNote } = await import("./components/remoteProblem");
  const draw = () => remoteProblemNote(p, remoteProblem(p, { kind, message })!);
  expect(draw().querySelector(".remote-problem-label")?.textContent).toBe(label);
  expect(draw().querySelector(".remote-detail")?.textContent).toBe(message);
  expect(draw().textContent).toContain("Status not read yet");
  const at = new Date(new Date().getFullYear() - 1, 0, 2, 15, 4).getTime();
  rememberRemote(p, at);
  expect(draw().querySelector("time")?.getAttribute("datetime")).toBe(new Date(at).toISOString());
  expect(draw().querySelector("time")?.textContent).toMatch(/^Status last read Jan 2, \d{4}, 3:04\sPM$/);
  expect(draw().textContent).not.toMatch(/seen/i);
});

it.each([
  ["a token", "command failed: kitchen status on imac: bad key gh\u0070_abcdefghij0123456789", "command failed: kitchen status on imac: bad key [REDACTED SECRET]"],
  ["a home path", "tool not found: kitchen: /Users/someone/acme/bin/kitchen: No such file", "tool not found: kitchen: [private path]: No such file"],
  ["a home path with spaces", "command failed: kitchen: open /Users/someone/My Secret Client/k.sock: refused", "command failed: kitchen: open [private path]: refused"],
  ["a quoted path", "command failed: kitchen: can't open '/Volumes/Acme Disk/Old Client' (os error 2)", "command failed: kitchen: can't open [private path] (os error 2)"],
  ["~ and a temp path", "command failed: kitchen: ~/acme/k.sock\n/private/var/folders/x1/T/k.log", "command failed: kitchen: [private path] [private path]"],
  ["a system path, kept", "command failed: kitchen: /opt/homebrew/bin/kitchen: not found", "command failed: kitchen: /opt/homebrew/bin/kitchen: not found"],
  ["a very long error", `command failed: kitchen: ${"retry ".repeat(5000)}`, `command failed: kitchen: ${"retry ".repeat(28)}retry…`],
])("shows a tool's error without what shouldn't be on screen: %s", async (_what, message, shown) => {
  const { remoteProblem } = await import("./remoteStatus");
  const { remoteProblemNote } = await import("./components/remoteProblem");
  const note = remoteProblemNote(p, remoteProblem(p, { kind: "failed", message })!);
  expect(note.querySelector(".remote-detail")?.textContent).toBe(shown);
  expect(shown.length).toBeLessThanOrEqual(200);
});

it("says when a Mac that can't be reached was last seen, with no error text of ssh's", async () => {
  const { rememberRemote, remoteProblem } = await import("./remoteStatus");
  const { remoteProblemNote } = await import("./components/remoteProblem");
  const draw = () => remoteProblemNote(p, remoteProblem(p, { kind: "unreachable", message: "ssh: No route to host" })!);
  expect(draw().textContent).toContain("Not seen yet");
  rememberRemote(p, Date.now() - 60_000);
  expect(draw().querySelector("time")?.textContent).toMatch(/^Last seen /);
  expect(draw().querySelector(".remote-detail")).toBeNull();
});

it("does not infer an outage from empty, exited or loading agent records", async () => {
  const { remoteProblem } = await import("./remoteStatus");
  expect(remoteProblem(p, { kitchen_id: "k", agents: [] })).toMatchObject({ label: "No agents in swarm", connected: true });
  // A project made without agents has nothing to check.
  expect(remoteProblem(p, { kitchen_id: "", agents: [], without_agents: true })).toBeNull();
  expect(remoteProblem(p, { kitchen_id: "k", agents: [{ name: "sous", role: "sous", state: "exited", active: null }] })).toBeNull();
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

it("leaves a kitchen Yoke is starting again, or couldn't, to the agents panel's note", async () => {
  const { remoteProblem } = await import("./remoteStatus");
  expect(remoteProblem(p, { kind: "restarting", message: "This project's agents are starting again." })).toBeNull();
  expect(remoteProblem(p, { kind: "restart_failed", message: "command failed: kitchen open on imac: Claude is not logged in" })).toBeNull();
  expect(remoteProblem(p, { kind: "not_running", message: "kitchen chef is not open; run kitchen open --resume" })).toBeNull();
});
