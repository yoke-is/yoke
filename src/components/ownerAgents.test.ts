// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("../chat", () => ({ loadThreads: vi.fn(), ensureBeadIds: vi.fn() }));
vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
const { state } = await import("../app");
const { ownerAgentsGroup } = await import("./ownerAgents");

it("heads an invited person's own agents Your agents, also where this window has no offers, and others' by name", () => {
  const agent = (member: string, owner: string) => ({ member, owner, name: "finch", runtime: "codex" });
  const heads = (offers: unknown[]) => {
    Object.assign(state, { role: "host", projects: [], selected: "r1", joined: [{ room: "r1", member: "m1", name: "Ana Lee", host: null, offers }] });
    state.status.set("r1", { agents: [], owner_agents: [agent("m1", "Ana Lee"), agent("m2", "Mira Holt")] } as never);
    return [...ownerAgentsGroup({ id: "r1", name: "Rocket" } as never)!.querySelectorAll("h2")].map((n) => n.textContent);
  };
  expect(heads([])).toEqual(["Your agents", "Mira Holt's agents"]);
  expect(heads([{ name: "finch", runtime: "codex", state: "approved" }])).toEqual(["Your agents", "Mira Holt's agents"]);
});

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

const rocket = { id: "r1", name: "Rocket" } as never;
/** An invited Owner's own window, as the app draws it: joined to Rocket, which Lena runs. */
const joinedOwner = (...offers: { name: string; runtime: string; state: string; chosen?: boolean }[]) => {
  Object.assign(state, { role: "host", projects: [], selected: "r1", notice: null, joined: [{ room: "r1", member: "m1", name: "Ana Lee", host: { name: "Lena Ortiz" }, access: "owner", offers }] });
};
const theRow = (name: string) => [...ownerAgentsGroup(rocket)!.querySelectorAll<HTMLElement>(".owner-offer")].find((r) => r.querySelector(".name")!.textContent === name)!;
const press = (name: string, label: string) => [...theRow(name).querySelectorAll("button")].find((b) => b.textContent === label)!.click();
const words = (name: string) => [...theRow(name).querySelectorAll(".note")].map((n) => n.textContent);
/** The next command's answer, held until the test gives it. */
const answered = () => {
  let give!: (offers: unknown) => void, refuse!: (why: unknown) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise((yes, no) => { give = yes; refuse = no; }));
  return { give: async (o: unknown) => { give(o); await new Promise((r) => setTimeout(r)); }, refuse: async (message: string) => { refuse({ kind: "failed", message }); await new Promise((r) => setTimeout(r)); } };
};

it("says on the row that an Add is under way, then that the agent takes messages", async () => {
  joinedOwner({ name: "kestrel", runtime: "claude", state: "approved", chosen: false });
  const host = answered();
  press("kestrel", "Add");
  expect(vi.mocked(invoke)).toHaveBeenLastCalledWith("guest_offer_agent", { id: "r1", name: "kestrel" });
  expect([...theRow("kestrel").querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([["Adding…", true], ["Withdraw", true]]);
  await host.give([{ name: "kestrel", runtime: "claude", state: "approved", chosen: true }]);
  expect(words("kestrel")).toEqual(["In this project. Yoke can't see what it's doing yet.", "Added. It can take messages now."]);
  expect([...theRow("kestrel").querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([["Withdraw", false]]);
});

it.each([
  ["Add", "add", "This Mac doesn't have that agent."],
  ["Withdraw", "withdraw", "Everything is stopped. Resume to withdraw an agent."],
])("says on the row why %s didn't go through, until the next press or change", async (label, verb, why) => {
  const before = { name: "kestrel", runtime: "claude", state: "approved", chosen: false };
  joinedOwner(before, { name: "probe", runtime: "codex", state: "approved", chosen: true });
  const host = answered();
  press("kestrel", label);
  await host.refuse(why);
  expect(words("kestrel")).toEqual(["In this project, but it can't take messages until you add it from this Mac.", `Couldn't ${verb} kestrel: ${why}`]);
  expect(words("probe")).toHaveLength(1);
  expect([...theRow("kestrel").querySelectorAll("button")].every((b) => !b.disabled)).toBe(true);
  // Pressed again, the reason goes; and a change to how the agent stands ends it too.
  const again = answered();
  press("kestrel", label);
  expect(words("kestrel")).toHaveLength(1);
  await again.refuse(why);
  expect(words("kestrel")).toHaveLength(2);
  joinedOwner({ ...before, state: "removed" });
  expect(words("kestrel")).toEqual(["Lena Ortiz removed it from this project"]);
  joinedOwner(before);
  expect(words("kestrel")).toHaveLength(1);
});

it("sends one Withdraw for two presses, and shows it waits for the owner's Yoke", async () => {
  joinedOwner({ name: "probe", runtime: "codex", state: "approved", chosen: true });
  const host = answered();
  const sent = vi.mocked(invoke).mock.calls.length;
  const row = theRow("probe");
  row.querySelector<HTMLButtonElement>(".owner-offer-withdraw")!.click();
  row.querySelector<HTMLButtonElement>(".owner-offer-withdraw")!.click();
  expect(vi.mocked(invoke).mock.calls.length - sent).toBe(1);
  expect(theRow("probe").querySelector("button")!.textContent).toBe("Withdrawing…");
  await host.give([{ name: "probe", runtime: "codex", state: "withdrawing", chosen: true }]);
  expect(words("probe")).toEqual(["Withdrawing it: waiting for Lena Ortiz's Yoke to take it out"]);
});

it("keeps the host's Stop and Remove inside an Owner's agent, and gives an invited person nothing to open", async () => {
  const project = { id: "r2", name: "Rocket" } as never;
  const finch = { member: "m1", owner: "Sam Ortiz", name: "finch", runtime: "codex" };
  const shown = () => [...ownerAgentsGroup(project)!.querySelectorAll("button")].map((b) => b.textContent);
  const room = { members: [], held: [], owner_agents: [finch, { ...finch, name: "scout", waiting: true }] };
  invoke.mockImplementation(async (cmd) => (cmd === "room_view" ? room : null));
  Object.assign(state, { role: "host", projects: [project], selected: "r2", joined: [], relayUp: true });
  await vi.waitFor(() => expect(ownerAgentsGroup(project)).not.toBeNull());
  expect(shown()).toEqual(["finch"]);
  ownerAgentsGroup(project)!.querySelector("button")!.click();
  expect(shown()).toEqual(["finch", "Stop", "Remove"]);
  Object.assign(state, { joined: [{ room: "r2", member: "m2", name: "Ana Lee" }] });
  state.status.set("r2", { agents: [], owner_agents: [finch] } as never);
  expect(shown()).toEqual([]);
});
