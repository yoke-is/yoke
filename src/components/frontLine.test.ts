// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chat } from "../chat";
import { state } from "../app";
import { tookFrontText, tookHandoffs } from "../frontLine";
import type { HandoffLine } from "../handoffLogic";
import { chatView } from "./chatView";

const p = { id: "p", name: "P", folder: "/p", kitchen: { host: "local", name: "k" }, chief: "Dragon" };
const at = Date.now() - 5_000;
const sent = { type: "sent", id: "m1", at, text: "Why is it slow?", to: "p", label: "Dragon" };
const reply = (file: string, is_final: boolean, text: string, extra: object = {}) => ({ type: "reply", id: "m1", at: at + 1_000, file, seq: null, is_final, text, ...extra });

const draw = (...events: object[]) => {
  chat.threads.set("p", [sent, ...events] as never);
  return chatView(p as never);
};
const lines = (el: HTMLElement) => [...el.querySelectorAll(".working")].map((w) => w.textContent);
const stands = (line: Partial<HandoffLine> | null) => tookHandoffs("p", line ? [{ id: "m1", stage: "sent", ask: false, ...line }] : []);

beforeEach(() => {
  state.projects = [p] as never;
  state.role = "host";
  const agent = (name: string, role: string, active: string | null) => ({ name, role, state: active ? "busy" : "idle", active });
  state.status = new Map([["p", { kitchen_id: "k", agents: [agent("sous", "sous", "t2"), agent("researcher-1", "researcher", null)] }]]) as never;
});
afterEach(() => {
  stands(null);
  tookFrontText({ thread: "p", id: "m1", text: null });
  state.status = new Map();
  vi.restoreAllMocks();
});

it("shows one line on the handoff in place of every other waiting line", () => {
  stands({ stage: "sent", to: "researcher-1" });
  const el = draw(reply("front-m1", false, "Passing it on."));
  expect(lines(el)).toEqual(["Sent to Researcher 1 · not picked up yet"]);
  expect(el.querySelector(".msg.me .received")?.textContent).toBe("Received");
  // In the channel, as an ordinary message: not a progress update in a thread.
  expect(el.querySelector(".msg.under-ask:not(.progress) .reply-body")?.textContent).toBe("Passing it on.");
  expect(el.querySelector(".thread-bar")).toBeNull();
  stands({ stage: "findings_in", to: "researcher-1", lead_ticket: "t2" });
  expect(lines(draw(reply("front-m1", false, "Passing it on.")))).toEqual(["Dragon is finishing the answer"]);
  stands({ stage: "sent", to: "sous" });
  expect(lines(draw())).toEqual(["Sent to Dragon · not picked up yet"]);
});

it("goes once the answer is in, whatever the last read said of the handoff", () => {
  stands({ stage: "picked_up", to: "researcher-1", at });
  const el = draw(reply("m1.md", true, "It was the badge."));
  expect(lines(el)).toEqual([]);
  expect(el.querySelector(".received")).toBeNull();
});

it("shows a reply as it is written until the thread has its own copy or it is taken back", () => {
  const partial = (el: HTMLElement) => el.querySelector(".being-written .reply-body")?.textContent;
  const said = (text: string | null) => tookFrontText({ thread: "p", id: "m1", text });
  expect(said("Passing")).toBe(true);
  expect(partial(draw())).toBe("Passing");
  expect(said("Passing it")).toBe(true);
  expect(partial(draw())).toBe("Passing it");
  expect(said(null)).toBe(true);
  expect(partial(draw())).toBeUndefined();
  said("Passing it");
  // An agent's own progress doesn't take its place; the front line's whole reply does.
  expect(partial(draw(reply("m1.1.md", false, "Looking.")))).toBe("Passing it");
  expect(partial(draw(reply("front-m1", false, "Passing it on.")))).toBeUndefined();
  said("Passing it");
  expect(partial(draw({ type: "cancelled", id: "m1", at: at + 1 }))).toBeUndefined();
});

it("offers Ask again when Yoke does no more by itself, and Cancel beside it on one that never went", () => {
  const buttons = (el: HTMLElement) => [...el.querySelectorAll(".working .link")].map((b) => b.textContent);
  stands({ stage: "unconfirmed", to: "sous", ask: true });
  expect(buttons(draw())).toEqual(["Ask again"]);
  stands({ stage: "picked_up", to: "sous", at });
  expect(buttons(draw())).toEqual([]);
  stands(null);
  sent.at = Date.now() - 30 * 3600_000;
  const el = draw({ type: "delivery", id: "m1", at, attempt: 1, state: "refused" });
  sent.at = at;
  expect(buttons(el)).toEqual(["Ask again", "Cancel"]);
  expect(el.querySelector(".received")).toBeNull();
});

it("keeps what a person has to act on in view of the handoff", () => {
  Object.assign(sent, { cook: "eng1", label: "eng1" });
  const roster = state.status.get("p") as { agents: object[] };
  roster.agents.push({ name: "eng1", role: "eng", state: "busy", active: "t5" });
  stands({ stage: "picked_up", to: "eng1", at });
  const line = (el: HTMLElement) => el.querySelector(".working")?.textContent;
  try {
    expect(line(draw())).toMatch(/^With eng1 · picked up .+ · Interrupt$/);
    const eng = roster.agents.at(-1)!, lead = roster.agents[0];
    const was = { ...eng }, held = { blocked: { reason: "needs approval: Bash" } };
    for (const how of [{ state: "blocked" }, { state: "busy", ...held }, { state: "idle", ...held }]) {
      Object.assign(eng, how);
      expect(line(draw()), JSON.stringify(how)).toBe("Waiting for eng1, who is blocked");
    }
    Object.assign(eng, { blocked: undefined }, was);
    // Once the findings are in, it waits on the lead alone.
    stands({ stage: "findings_in", to: "eng1", lead_ticket: "t2" });
    Object.assign(eng, held);
    expect(line(draw())).toBe("Dragon is finishing the answer");
    // Its own busy turn is on something else by then, so an interrupt of it says nothing of this.
    Object.assign(eng, { blocked: undefined });
    expect(line(draw())).toBe("Dragon is finishing the answer");
    expect(line(draw({ type: "interrupted", id: "i0", at: at + 1, to: "p", label: "eng1", cook: "eng1" }))).toBe("Dragon is finishing the answer");
    Object.assign(lead, held);
    expect(line(draw())).toBe("Findings are in, waiting for Dragon, who is blocked");
    Object.assign(lead, { blocked: undefined });
    stands({ stage: "picked_up", to: "eng1", at });
    chat.pollError.set("m1", "the Mac didn't answer");
    expect(line(draw())).toContain("can't check for a reply right now (the Mac didn't answer)");
    chat.pollError.delete("m1");
    const el = draw({ type: "interrupted", id: "i1", at: at + 1, to: "p", label: "eng1", cook: "eng1" });
    expect(line(el)).toContain("eng1 was interrupted, so no answer will come until it's told to go on.");
    expect(el.textContent).not.toContain("With eng1");
    // Interrupted before it took the message, which then went to the lead.
    stands({ stage: "picked_up", to: "sous", at });
    expect(line(draw({ type: "interrupted", id: "i1", at: at + 1, to: "p", label: "eng1", cook: "eng1" }))).toMatch(/^With Dragon · picked up /);
  } finally {
    Object.assign(sent, { cook: undefined, label: "Dragon" });
    chat.pollError.delete("m1");
  }
});

it("offers nothing to press on someone else's message", () => {
  const theirs = { ...sent, id: "m2", author: { id: "g", name: "Sam", role: "guest" } };
  tookHandoffs("p", [{ id: "m2", stage: "unconfirmed", to: "sous", ask: true }]);
  chat.threads.set("p", [theirs] as never);
  const el = chatView(p as never);
  expect(lines(el)).toEqual(["May not have reached Dragon"]);
  expect(el.querySelectorAll(".working button")).toHaveLength(0);
  expect(el.querySelector(".received")).toBeNull();
});

it("says Received while any of the agents asked has yet to answer", () => {
  const both = ["m1", "m2"].map((id, i) => ({ ...sent, id, group_id: "g1", cook: `eng${i + 1}`, label: `eng${i + 1}` }));
  const done = (id: string) => ({ ...reply(`${id}.md`, true, "Done."), id });
  const received = (...events: object[]) => {
    chat.threads.set("p", [...both, ...events] as never);
    return chatView(p as never).querySelectorAll(".received").length;
  };
  expect(received()).toBe(1);
  expect(received(done("m1"))).toBe(1);
  expect(received(done("m2"))).toBe(1);
  expect(received(done("m1"), done("m2"))).toBe(0);
});
