import { expect, it } from "vitest";
import { peopleOnly, withoutAgents, type Project } from "./logic";
import { turns, type ChatEvent } from "./thread";

const garden: Project = { id: "g", name: "Garden", folder: "/garden", kitchen: { host: "local", name: "" } };
const none = { kitchen_id: "", agents: [] };

it("is a project on this Mac that has no swarm and whose status lists no agents", () => {
  expect(withoutAgents(garden, none)).toBe(true);
  // Not read yet, or not readable: nothing is known, so nothing is said.
  for (const st of [undefined, "loading", { kind: "failed", message: "x" }]) expect(withoutAgents(garden, st)).toBe(false);
  expect(withoutAgents({ ...garden, kitchen: { host: "local", name: "garden" } }, none)).toBe(false);
  expect(withoutAgents({ ...garden, kitchen: { host: "imac", name: "" } }, none)).toBe(false);
  expect(withoutAgents({ ...garden, folder: "" }, none)).toBe(false);
});

it("an invited person knows it from what the host's Yoke says, and not from an older one's silence", () => {
  const joined: Project = { ...garden, folder: "", kitchen: { host: "the owner's Mac", name: "" } };
  expect(peopleOnly(joined, { ...none, without_agents: true })).toBe(true);
  expect(peopleOnly(joined, none)).toBe(false);
  expect(peopleOnly(joined, "loading")).toBe(false);
  expect(peopleOnly(garden, none)).toBe(true);
  // What only the host's own window offers stays there.
  expect(withoutAgents(joined, { ...none, without_agents: true })).toBe(false);
});

it("a message with no agent to go to is to the project's people, so nobody's answer is awaited", () => {
  const sent = (label: string): ChatEvent => ({ type: "sent", id: "m1", at: 1, text: "shall we start?", to: "g", label, unwatched: true });
  expect(turns([sent("")])[0].toPeople).toBe(true);
  // Yoke's own setup message, to the Concierge, is not.
  expect(turns([sent("Concierge")])[0].toPeople).toBeFalsy();
});
