import { expect, it } from "vitest";
import { recentActivity } from "./agentPanelLogic";
import type { ChatEvent } from "./thread";

const line = (id: string, at: number, from: string, to: string, extra: object = {}) =>
  ({ type: "agent_chat", id, at, from: { name: from, project: "p" }, to: { name: to, project: "p" }, text: `${id} text`, ...extra }) as ChatEvent;

it("lists the lines an agent sent or was sent, newest first, up to the limit", () => {
  const events = [
    line("a", 1, "sous", "Atlas"),
    line("b", 3, "Atlas", "sous"),
    line("c", 2, "sous", "Pebble"),
    { type: "sent", id: "s", at: 4, text: "Atlas, hi", to: "p", label: "AD" } as ChatEvent,
    line("d", 5, "Atlas", "AP"),
  ];
  expect(recentActivity(events, "p", "Atlas", 10).map((x) => [x.event.id, x.way, x.other])).toEqual([["d", "to", "AP"], ["b", "to", "sous"], ["a", "from", "sous"]]);
  expect(recentActivity(events, "p", "Atlas", 2).map((x) => x.event.id)).toEqual(["d", "b"]);
});

it("leaves out a same-named agent of another project and the host's own posts", () => {
  const elsewhere = { type: "agent_chat", id: "x", at: 1, from: { name: "Atlas", project: "q" }, to: { name: "AP", project: "q" }, text: "x" } as ChatEvent;
  const host = line("h", 2, "Atlas", "AP", { from: { name: "Atlas", project: "p", person: true } });
  expect(recentActivity([elsewhere, host], "p", "Atlas", 10)).toEqual([]);
});

it("leaves out roster notes: an agent added or leaving sent nothing", () => {
  const events = [line("t", 1, "sous", "Atlas", { activity: "ticket" }), line("h", 2, "sous", "Atlas", { activity: "hired" }), line("c", 3, "Atlas", "sous", { activity: "clocked_out" }), line("r", 4, "Atlas", "sous", { activity: "report" })];
  expect(recentActivity(events, "p", "Atlas", 10).map((x) => x.event.id)).toEqual(["r", "t"]);
});
