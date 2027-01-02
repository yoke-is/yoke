// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";

const call = vi.fn();
const refreshProject = vi.fn(async () => {});
const state = { role: "host", projects: [] as unknown[], status: new Map<string, unknown>() };
vi.mock("../app", () => ({ call, refreshProject, render: vi.fn(), state }));
vi.mock("../agents", () => ({ agents: { aliases: { p: { eng1: "Ada" } } } }));

const { ownerAskBar, forgetOwnerAsk } = await import("./ownerAsk");
const settle = () => new Promise((r) => setTimeout(r));
const text = () => ownerAskBar()?.textContent ?? null;
const buttons = () => [...ownerAskBar()!.querySelectorAll("button")];
const press = (label: string) => buttons().find((b) => b.textContent === label)!.click();
const agent = (name: string, was: string, ask: string | null = "me") => ({ name, role: "eng", state: "idle", owner: { name: "DROdio", user_id: was, this_mac: false, ask } });
const show = (...agents: unknown[]) => state.status.set("p", { kitchen_id: "k", agents });
const QUESTION = "Are these 2 agents yours? Ada and birch were added under another Yoke account named “DROdio”. If that was you, say yes. Yoke can then move them off a full Claude account, and you can change their autonomy. If not, they stay where they are. Your answer covers all of that account's agents, in every project.";

beforeEach(() => {
  forgetOwnerAsk();
  call.mockReset().mockResolvedValue(null);
  refreshProject.mockClear();
  state.role = "host";
  state.projects = [{ id: "p", name: "Garden", chief: null, kitchen: { host: "local" } }];
  state.status.clear();
  show(agent("eng1", "old"), agent("birch", "old"), agent("cy", "me", null));
});

it("asks once about the agents linked only by a name, and saves nothing until an answer", async () => {
  expect(text()).toBe(`${QUESTION}Yes, they're mineNo`);
  await settle();
  expect(call).not.toHaveBeenCalled();
  show(agent("cy", "me", null));
  expect(ownerAskBar()).toBeNull();
});

it("a yes is sent for that account and the question goes, with Undo asking again", async () => {
  press("Yes, they're mine");
  await settle();
  expect(call.mock.calls).toEqual([["agent_owner_claim", { me: "me", was: "old", yours: true }]]);
  expect(refreshProject).toHaveBeenCalledWith("p");
  // The status on screen is still the one from before the answer.
  expect(text()).toBe("Ada and birch count as yours now. Yoke can move them off a full Claude account, and you can change their autonomy.UndoOK");
  press("Undo");
  await settle();
  expect(call).toHaveBeenLastCalledWith("agent_owner_claim", { me: "me", was: "old", yours: null });
  // Undo doesn't touch a level set since the yes, and the question says so until it is answered again.
  expect(text()).toBe(`${QUESTION} Any autonomy level you set meanwhile stays.Yes, they're mineNo`);
  press("No");
  await settle();
  press("Undo");
  await settle();
  expect(text()).toBe(`${QUESTION}Yes, they're mineNo`);
});

it("promises a move only for agents on Claude, and neither a move nor autonomy for a Concierge", async () => {
  const concierge = { ...agent("sous", "old"), role: "sous" };
  const claude = { ...agent("birch", "old"), backend: "claude" };
  const codex = (name: string) => ({ ...agent(name, "old"), backend: "codex" });
  for (const [agents, says, then] of [
    [[claude], "Yoke can move it off a full Claude account, and you can change its autonomy.", true],
    [[codex("elm")], "You can change its autonomy.", true],
    [[codex("elm"), codex("fir")], "You can change their autonomy.", true],
    [[claude, codex("elm")], "Yoke can move the Claude agents on this Mac off a full account, and you can change their autonomy.", true],
    [[concierge, claude], "Yoke can move them off a full Claude account, and you can change their autonomy; the Concierge stays as it is.", true],
    [[concierge, codex("elm")], "You can change their autonomy; the Concierge stays as it is.", true],
    [[concierge, { ...concierge, name: "lead" }, claude], "Yoke can move them off a full Claude account, and you can change their autonomy; the Concierges stay as they are.", true],
    [[concierge], "", false],
  ] as const) {
    forgetOwnerAsk();
    show(...agents);
    expect(text()).toContain(then ? `say yes. ${says.replace(" can ", " can then ")} If not` : "say yes and it counts as yours. If not");
    buttons()[0].click();
    await settle();
    expect(text()).toContain(`as yours now.${then ? ` ${says}` : ""}Undo`);
    press("Undo");
    await settle();
    expect(text()!.includes("Any autonomy level you set meanwhile stays.")).toBe(then);
  }
});

it("promises no move for agents on another Mac, whose account stays", () => {
  state.projects.push({ id: "p2", name: "Orchard", chief: null, kitchen: { host: "studio" } });
  state.status.set("p2", { kitchen_id: "k2", agents: [agent("elm", "old")] });
  show();
  expect(text()).toContain("say yes. You can then change its autonomy. If not");
  show(agent("birch", "old"));
  expect(text()).toContain("Yoke can then move the Claude agents on this Mac off a full account, and you can change their autonomy. If not");
});

it("asks about agents added while nobody was signed in, apart from another account's", async () => {
  const before = (name: string, ask_as = "this-mac:5-6") => ({ ...agent(name, ""), owner: { name: "DROdio", this_mac: true, ask: "me", ask_as } });
  show(before("sous"), before("eng1"));
  expect(text()).toContain("added here while nobody was signed in to Yoke. Yoke can't tell who added them, because more than one person may use this Mac. If that was you, say yes. Yoke can then move them off a full Claude account, and you can change their autonomy. If not, they stay where they are. Your answer covers all agents added that way so far, in every project.");
  press("Yes, they're mine");
  await settle();
  expect(call.mock.calls).toEqual([["agent_owner_claim", { me: "me", was: "this-mac:5-6", yours: true }]]);
  // Another account's agents are still asked about on their own.
  show(before("sous"), agent("birch", "old"));
  expect(text()).toContain("birch was added under another Yoke account named “DROdio”");
  // And ones added since, with nobody signed in again, in the same window.
  show(before("sous"), before("zed", "this-mac:9-9"));
  expect(text()).toContain("Is this agent yours? zed was added here");
});

it("a no is sent as no, and OK clears the note without asking again", async () => {
  press("No");
  await settle();
  expect(call.mock.calls).toEqual([["agent_owner_claim", { me: "me", was: "old", yours: false }]]);
  expect(text()).toBe("Ada and birch stay as they are. Yoke won't ask about them again.UndoOK");
  press("OK");
  expect(ownerAskBar()).toBeNull();
});

it("while an answer is being saved takes no second one, whatever a status read brings, and a failed save keeps the question", async () => {
  let fail!: (e: unknown) => void;
  call.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  press("Yes, they're mine");
  expect(buttons().every((b) => b.disabled)).toBe(true);
  show(agent("eng1", "old"), agent("birch", "old"));
  expect(buttons().every((b) => b.disabled)).toBe(true);
  press("No");
  expect(call).toHaveBeenCalledTimes(1);
  fail({ kind: "failed", message: "The disk is full." });
  await settle();
  expect(text()).toBe(`${QUESTION}Yes, they're mineNoThe disk is full.`);
  expect(buttons().every((b) => !b.disabled)).toBe(true);
});

it("asks about one account at a time and names at most three of its agents", async () => {
  show(...["a", "b", "c", "d", "e"].map((n) => agent(n, "old")), agent("zed", "older"));
  expect(text()).toContain("Are these 5 agents yours? a, b, c and 2 more were added");
  press("No");
  await settle();
  expect(text()).toContain("Is this agent yours? zed was added under another Yoke account named “DROdio”. If that was you, say yes. Yoke can then move it off a full Claude account, and you can change its autonomy.");
});

it("counts an agent once when two projects share its swarm, and same-named agents of two swarms apart", () => {
  state.projects.push({ id: "p2", name: "Orchard", chief: null, kitchen: { host: "local" } });
  state.status.set("p2", { kitchen_id: "k", agents: [agent("eng1", "old"), agent("birch", "old")] });
  expect(text()).toBe(`${QUESTION}Yes, they're mineNo`);
  state.status.set("p2", { kitchen_id: "k2", agents: [agent("birch", "old")] });
  expect(text()).toContain("Are these 3 agents yours? Ada, birch and birch were added");
});

it("never asks a guest", () => {
  state.role = "guest";
  expect(ownerAskBar()).toBeNull();
});
