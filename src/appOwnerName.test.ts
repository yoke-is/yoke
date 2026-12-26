// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
const { call, state } = await import("./app");
const { callOwner } = await import("./role");

const refusal = "The host's Yoke didn't answer; try again.";
const said = (cmd: string, args?: Record<string, unknown>) => call(cmd, args).then(() => "", (e: { message: string }) => e.message);

beforeEach(() => {
  invoke.mockReset();
  invoke.mockRejectedValue({ kind: "offline", message: refusal });
  Object.assign(state, { role: "host", projects: [], selected: "own", joined: [{ room: "r1", host: { name: "Lena Ortiz" } }] });
});

it("names the owner in a joined project's refusals, whichever project is on screen", async () => {
  expect(await said("library_list", { id: "r1" })).toBe("Lena Ortiz's Yoke didn't answer; try again.");
  expect(await said("guest_members")).toBe("Lena Ortiz's Yoke didn't answer; try again.");
});

it("leaves a refusal about another project, or one with no known owner, as it was said", async () => {
  expect(await said("library_list", { id: "own" })).toBe(refusal);
  expect(await said("host_name")).toBe(refusal);
  expect(await said("guest_join", { link: "x" })).toBe(refusal);
  state.role = "guest";
  expect(await said("chat_send", { id: "left" })).toBe(refusal);
  // As a view words the same refusal again.
  expect(callOwner(refusal, "left")).toBe(refusal);
  state.joined = [{ room: "r1", host: null }] as never;
  expect(await said("library_list", { id: "r1" })).toBe(refusal);
});
