// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.mock("./components/team", () => ({ noteLatest: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
const { state, inboxShown } = await import("./app");

it("counts your inbox under People as the Inbox, and no one else's", () => {
  state.role = "host";
  state.selected = "p";
  state.joined = null;
  state.mode = { kind: "inbox" };
  expect(inboxShown()).toBe(true);
  state.mode = { kind: "people", person: "you", inbox: true };
  expect(inboxShown()).toBe(true);
  state.mode = { kind: "people", person: "you" };
  expect(inboxShown()).toBe(false);
  state.mode = { kind: "people", person: "id:ana", inbox: true };
  expect(inboxShown()).toBe(false);
  // In a project you joined, your inbox there is your side panel's sections, not the host's Inbox.
  state.joined = { room: "p" } as unknown as typeof state.joined;
  state.mode = { kind: "people", person: "you", inbox: true };
  expect(inboxShown()).toBe(false);
});
