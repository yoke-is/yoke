import { expect, it } from "vitest";
import { kitchenLabel, peopleOnly, withoutAgents, type Project } from "./logic";
import { waitingOnOthers } from "./catchUpLogic";
import { undoHint } from "./teamLogic";
import { turns, type ChatEvent } from "./thread";

const garden: Project = { id: "g", name: "Garden", folder: "/garden", kitchen: { host: "local", name: "no-swarm:g" } };
const none = { kitchen_id: "", agents: [] };

it("is a project made without agents, and never one whose swarm is still being found", () => {
  expect(withoutAgents(garden)).toBe(true);
  expect(kitchenLabel(garden)).toBe("No agents on this Mac");
  for (const name of ["garden", ""]) expect(withoutAgents({ kitchen: { host: "local", name } })).toBe(false);
  const started = { id: "a", at: 1, project: "g", kind: "own_team", summary: "", before: garden.kitchen, after: { host: "local", name: "garden" }, undone: false } as Parameters<typeof undoHint>[0];
  expect(undoHint(started, [garden])).toBe("Undo leaves the project without agents. The ones that started keep running.");
});

it("an invited person knows it from what the host's Yoke says, and not from an older one's silence", () => {
  const joined: Project = { ...garden, folder: "", kitchen: { host: "the owner's Mac", name: "" } };
  expect(peopleOnly(joined, { ...none, without_agents: true })).toBe(true);
  expect(peopleOnly(joined, none)).toBe(false);
  expect(peopleOnly(joined, "loading")).toBe(false);
  expect(peopleOnly(garden, none)).toBe(true);
  // What only the host's own window offers stays there.
  expect(withoutAgents(joined)).toBe(false);
});

it("a message with no agent to go to is to the project's people, so nobody's answer is awaited", () => {
  const sent = (label: string): ChatEvent => ({ type: "sent", id: "m1", at: 1, text: "shall we start?", to: "g", label, unwatched: true });
  expect(turns([sent("")])[0].toPeople).toBe(true);
  // So Catch up doesn't list it as waiting on an agent.
  expect(waitingOnOthers(turns([sent("")]), { name: "DROdio", role: "host" })).toEqual([]);
  expect(waitingOnOthers(turns([sent("Concierge")]), { name: "DROdio", role: "host" })).toHaveLength(1);
  // Yoke's own setup message, to the Concierge, is not.
  expect(turns([sent("Concierge")])[0].toPeople).toBeFalsy();
});
