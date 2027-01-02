// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const listed = vi.hoisted(() => ({ agents: [] as { id: string; name: string; life: string; at: number }[], backup: null as unknown }));
const app = vi.hoisted(() => ({
  state: { joined: null as { access: string } | null },
  call: vi.fn(async (cmd: string) => {
    if (cmd === "node_backup" && listed.backup instanceof Error) throw listed.backup;
    return cmd === "node_agents" || cmd === "guest_own_agents" ? structuredClone(listed.agents) : cmd === "node_backup" ? structuredClone(listed.backup) : null;
  }),
  render: vi.fn(),
  showNotice: vi.fn(),
}));
vi.mock("../app", () => app);
vi.mock("../role", () => ({ isGuestIn: () => !!app.state.joined, onServer: () => undefined }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as never;
const reads = () => app.call.mock.calls.filter((c) => c[0] === "node_agents").length;
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  app.call.mockClear();
  app.render.mockClear();
  listed.agents = [];
  listed.backup = null;
  app.state.joined = null;
  document.body.replaceChildren();
});
afterEach(() => vi.useRealTimers());

it("reads the node again every 5 seconds while it shows, and redraws only on a change", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  // No agents yet: the section is on the page, hidden, so one started later still shows.
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(reads()).toBe(1);
  expect(document.querySelector<HTMLElement>(".node-agents")!.hidden).toBe(true);
  app.render.mockClear();

  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  expect(app.render).not.toHaveBeenCalled();

  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(3);
  expect(app.render).toHaveBeenCalledTimes(1);

  // Closed, it stops reading.
  document.body.replaceChildren();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(reads()).toBe(3);
});

it("says an agent a Stop left didn't stop, not in green, with its Stop, until it ends", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  const a = { id: "a1", name: "Atlas", at: 1 };
  const agents = [{ ...a, life: "running", unstopped: true }, { ...a, life: "running" }, { ...a, life: "exited", unstopped: true }];
  listed.agents = agents;
  document.body.append(nodeAgents(p)!);
  await settle();
  document.body.replaceChildren(nodeAgents(p)!);
  const rows = [...document.querySelectorAll(".node-agent")].map((r) =>
    [r.querySelector(".node-agent-state")!.textContent, r.querySelector(".node-life.green") !== null, r.querySelector("button") !== null]);
  expect(rows).toEqual([["Didn't stop: press Stop again", false, true], ["Running", true, true], ["Ended", false, false]]);
});

it("draws nothing for a read that leaves the section empty, or that was refused before the node was asked", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  // While the project's swarm is being prepared the read fails, then it answers with no agents.
  app.call.mockImplementationOnce(async () => {
    throw { kind: "preparing", message: "This project's swarm is being prepared. Try again shortly." };
  });
  document.body.append(nodeAgents(p)!);
  await settle();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  expect(app.render).not.toHaveBeenCalled();

  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  await vi.advanceTimersByTimeAsync(5_000);
  expect(app.render).toHaveBeenCalledTimes(1);
});

it("says the agents couldn't be read while a node that never listed any doesn't answer", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  app.call.mockImplementationOnce(async () => {
    throw { kind: "failed", message: "This Mac's Yoke node isn't running." };
  });
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(app.render).toHaveBeenCalledTimes(1);
  document.body.replaceChildren(nodeAgents(p)!);
  const section = () => document.querySelector<HTMLElement>(".node-agents")!;
  expect(section().hidden).toBe(false);
  expect(section().textContent).toContain("can't be read now, so some may still be running");
  expect(section().querySelector(".node-agent")).toBeNull();

  // Back, with no agents: nothing to say.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(app.render).toHaveBeenCalledTimes(2);
  document.body.replaceChildren(nodeAgents(p)!);
  expect(section().hidden).toBe(true);
});

it("keeps an ended agent ended when the node stops answering, and says others may still run", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "exited", at: 1 }, { id: "a2", name: "Birch", life: "stopped", at: 1 }];
  document.body.append(nodeAgents(p)!);
  await settle();
  app.render.mockClear();
  app.call.mockImplementationOnce(async () => {
    throw { kind: "failed", message: "This Mac's Yoke node isn't running." };
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(app.render).toHaveBeenCalledTimes(1);
  document.body.replaceChildren(nodeAgents(p)!);
  expect([...document.querySelectorAll(".node-agent-state")].map((e) => e.textContent)).toEqual(["Ended", "Stopped"]);
  expect(document.querySelector(".node-agents")!.textContent).toContain("some may still be running");
});

it("doesn't keep saying Running once the node stops answering", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  document.body.append(nodeAgents(p)!);
  await settle();
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Running");

  app.call.mockImplementationOnce(async () => {
    throw new Error("no answer");
  });
  await vi.advanceTimersByTimeAsync(5_000);
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Node not answering");
  expect(document.querySelector(".node-life.green")).toBeNull();
  // The agent may still run, so its Stop stays.
  expect(document.querySelector(".node-agent-row-stop")).not.toBeNull();
  // One press stops it, so it is drawn red.
  expect(document.querySelector(".node-agent-row-stop")!.classList.contains("danger")).toBe(true);

  await vi.advanceTimersByTimeAsync(5_000);
  document.body.replaceChildren(nodeAgents(p)!);
  expect(document.querySelector(".node-agent-state")!.textContent).toBe("Running");
});

it("still shows a running agent, with Stop, when only the read of its saved work fails", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  listed.backup = new Error("busy");
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-agent-state")!.textContent).toBe("Running");
  expect(el.querySelector(".node-agent-row-stop")).not.toBeNull();
  expect(el.querySelector(".node-stale")!.textContent).toContain("couldn't be checked just now");
});

it("says so when the first read of the saved work fails with no agent running, until one is answered", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = new Error("busy");
  document.body.append(nodeAgents(p)!);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-stale")).not.toBeNull();
  listed.backup = null;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(nodeAgents(p)!.hidden).toBe(true);
});

it("still says the saved work couldn't be checked when the node then answers nothing at all", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = new Error("busy");
  document.body.append(nodeAgents(p)!);
  await settle();
  app.call.mockImplementationOnce(async () => {
    throw new Error("no answer");
  });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-stale")!.textContent).toBe(
    "The node's agents can't be read now, so some may still be running, and whether their work is saved couldn't be checked. Yoke keeps trying.",
  );
});

it("shows the question, and says the agents didn't answer, when only the read of the agents fails", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = { ask: "https://example.com/x.git" };
  app.call.mockImplementationOnce(async () => {
    throw new Error("no answer");
  });
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-backup")!.textContent).toContain("https://example.com/x.git");
  expect(el.querySelector(".node-stale")!.textContent).toBe("The node's agents can't be read now, so some may still be running. Yoke keeps trying.");
});

it("draws nothing when neither first read is answered, as while the project is being prepared", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = new Error("being prepared");
  app.call.mockImplementationOnce(async () => {
    throw new Error("being prepared");
  });
  nodeAgents(p);
  await settle();
  expect(nodeAgents(p)!.hidden).toBe(true);
});

it("says in one message that a node which died before Yoke started left its agents and their saved work unknown", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  const died = Object.assign(new Error("This Mac's Yoke node isn't running."), { kind: "failed" });
  listed.backup = died;
  app.call.mockImplementationOnce(async () => {
    throw died;
  });
  nodeAgents(p);
  await settle();
  expect([...nodeAgents(p)!.querySelectorAll(".node-stale")].map((e) => e.textContent)).toEqual([
    "The node's agents can't be read now, so some may still be running, and whether their work is saved couldn't be checked. Yoke keeps trying.",
  ]);
});

it("keeps what isn't backed up, as out of date, once the node isn't running", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = { not_saved: [{ task: "t-1", name: "Atlas", why: "Not yet." }] };
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(nodeAgents(p)!.querySelector(".node-stale")).toBeNull();
  listed.backup = null;
  await vi.advanceTimersByTimeAsync(5_000);
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-not-saved")!.textContent).toContain("Not backed up t-1");
  expect(el.querySelector(".node-stale")).not.toBeNull();
  listed.backup = { not_saved: [] };
  await vi.advanceTimersByTimeAsync(5_000);
  expect(nodeAgents(p)!.hidden).toBe(true);
});

it("says in one message, once a node that crashed left work not backed up, that agents may run and that this may be out of date", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = { not_saved: [{ task: "t-1", name: "Atlas", why: "Not yet." }] };
  document.body.append(nodeAgents(p)!);
  await settle();
  listed.backup = null;
  app.call.mockImplementationOnce(async () => {
    throw { kind: "failed", message: "This Mac's Yoke node isn't running." };
  });
  await vi.advanceTimersByTimeAsync(5_000);
  const el = nodeAgents(p)!;
  expect([...el.querySelectorAll(".node-stale")].map((e) => e.textContent)).toEqual([
    "The node's agents can't be read now, so some may still be running, and what is said here of their saved work may be out of date. Yoke keeps trying.",
  ]);
  expect(el.querySelector(".node-not-saved")!.textContent).toContain("Not backed up t-1");
});

it("keeps the question and what isn't backed up when a later read of the saved work fails", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  listed.backup = { ask: "https://example.com/x.git", not_saved: [{ task: "t-1", name: "Atlas", why: "Not yet." }] };
  document.body.append(nodeAgents(p)!);
  await settle();
  listed.backup = new Error("busy");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads()).toBe(2);
  const el = nodeAgents(p)!;
  expect(el.querySelector(".node-backup")!.textContent).toContain("https://example.com/x.git");
  expect(el.querySelector(".node-not-saved")!.textContent).toContain("Not backed up t-1");
  expect(el.querySelector(".node-stale")).not.toBeNull();
  expect(el.querySelector(".node-agent-state")!.textContent).toBe("Running");
});

it("leaves its next read alone once the page is gone, as after a test file's environment is torn down", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  document.body.append(nodeAgents(p)!);
  await settle();
  expect(reads()).toBe(1);

  vi.stubGlobal("document", undefined);
  try {
    await expect(vi.advanceTimersByTimeAsync(5_000)).resolves.not.toThrow();
  } finally {
    vi.unstubAllGlobals();
  }
  expect(reads()).toBe(1);
});

it("asks about a public remote with no agent running, sends the answer for that remote, and offers its undo", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  const remote = "https://github.com/o/r.git";
  listed.backup = { ask: remote, not_saved: [{ task: "t-1", name: "Atlas", why: "You haven't said yet." }] };
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-backup p")!.textContent).toContain(`${remote} as they work? Check the address: anyone may be able to read it, or an agent may have set it. Any commits of yours it is built on go too. Recommended`);
  expect(el.querySelector(".node-not-saved")!.textContent).toBe("Not backed up t-1 (Atlas). You haven't said yet.");
  const buttons = () => [...nodeAgents(p)!.querySelectorAll<HTMLButtonElement>(".node-backup button")];
  expect(buttons().map((b) => b.textContent)).toEqual(["Save them there", "Don't save"]);

  listed.backup = { public: remote, not_saved: [] };
  buttons()[0].click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("node_backup_public", { id: "p", remote, allow: true });
  expect(buttons().map((b) => b.textContent)).toEqual(["Stop saving"]);
  buttons()[0].click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("node_backup_public", { id: "p", remote, allow: false });
});

it("says where work is saved with no question asked, and offers to stop it", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  const remote = "git@github.com:o/r.git";
  listed.backup = { ask: null, refused: null, public: null, saved: remote, not_saved: [] };
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  expect(el.hidden).toBe(false);
  expect(el.querySelector(".node-backup p")!.textContent).toBe(`What is committed in agents' folders is saved to ${remote}, with any commits of yours it is built on.`);
  const [stop, ...more] = el.querySelectorAll<HTMLButtonElement>(".node-backup button");
  expect(stop.textContent).toBe("Stop saving");
  expect(more).toEqual([]);
  stop.click();
  await settle();
  expect(app.call).toHaveBeenCalledWith("node_backup_public", { id: "p", remote, allow: false });
});

it("keeps the question open when the answer couldn't be saved", async () => {
  const { nodeAgents } = await import("./nodeAgents");
  listed.backup = { ask: "https://github.com/o/r.git" };
  nodeAgents(p);
  await settle();
  const el = nodeAgents(p)!;
  const [yes] = el.querySelectorAll<HTMLButtonElement>(".node-backup button");
  app.call.mockImplementationOnce(async () => {
    throw { message: "Not confirmed with Touch ID or your password." };
  });
  yes.click();
  await settle();
  expect(app.showNotice).toHaveBeenCalledWith("Your choice wasn't saved: Not confirmed with Touch ID or your password.");
  expect(yes.disabled).toBe(false);
  expect(nodeAgents(p)!.querySelectorAll(".node-backup button")).toHaveLength(2);
});

it.each(["owner", "collaborator", "viewer"])("lists and stops the agents a person started for a project they joined, while they are its %s", async (access) => {
  const { nodeAgents } = await import("./nodeAgents");
  const joined = { ...(p as object), kitchen: { host: "the owner's Mac", name: "kitchen" } } as never;
  app.state.joined = { access };
  listed.agents = [{ id: "a1", name: "Atlas", life: "running", at: 1 }];
  nodeAgents(joined);
  await settle();
  expect(app.call.mock.calls).toEqual([["guest_own_agents", { id: "p" }]]);
  nodeAgents(joined)!.querySelector<HTMLButtonElement>(".node-agent-row-stop")!.click();
  expect(app.call).toHaveBeenLastCalledWith("guest_own_agent_stop", { id: "p", agent: "a1" });
});
