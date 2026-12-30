// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
const { state } = await import("../app");
const { ownerAgentsGroup } = await import("./ownerAgents");

it("names the project's owner on the status of an Owner's own agents, once the name is known", () => {
  const project = { id: "r1", name: "Rocket" } as never;
  const offers = [{ name: "probe", runtime: "codex", state: "waiting" }, { name: "scout", runtime: "codex", state: "declined" }];
  const lines = (host: { name: string } | null) => {
    Object.assign(state, { role: "host", projects: [], selected: "r1", joined: [{ room: "r1", member: "m1", name: "Ana Lee", host, offers }] });
    return [...ownerAgentsGroup(project)!.querySelectorAll(".owner-offer .note")].map((n) => n.textContent);
  };
  expect(lines({ name: "Lena Ortiz" })).toEqual(["Waiting for Lena Ortiz's Approve", "Lena Ortiz declined it"]);
  expect(lines(null)).toEqual(["Waiting for the owner's Approve", "The owner declined it"]);
});
