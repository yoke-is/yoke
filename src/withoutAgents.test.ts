import { expect, it } from "vitest";
import { withoutAgents, type Project } from "./logic";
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

it("a message with no agent to go to is to the project's people, so nobody's answer is awaited", () => {
  const sent = (label: string): ChatEvent => ({ type: "sent", id: "m1", at: 1, text: "shall we start?", to: "g", label, unwatched: true });
  expect(turns([sent("")])[0].toPeople).toBe(true);
  // Yoke's own setup message, to the Concierge, is not.
  expect(turns([sent("Concierge")])[0].toPeople).toBeFalsy();
});
