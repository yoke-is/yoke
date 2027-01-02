// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chat } from "../chat";
import { state } from "../app";
import { tookFrontText, tookHandoffs } from "../frontLine";
import type { HandoffLine } from "../handoffLogic";
import { chatView, threadMessages } from "./chatView";

const p = { id: "p", name: "P", folder: "/p", kitchen: { host: "local", name: "k" }, chief: "Dragon" };
const at = Date.now() - 5_000;
const sent = { type: "sent", id: "m1", at, text: "Why is it slow?", to: "p", label: "Dragon" };
const reply = (file: string, is_final: boolean, text: string, extra: object = {}) => ({ type: "reply", id: "m1", at: at + 1_000, file, seq: null, is_final, text, ...extra });

const draw = (...events: object[]) => {
  chat.threads.set("p", [sent, ...events] as never);
  return chatView(p as never);
};
/** The message's thread, as its panel draws it. */
const thread = (...events: object[]) => {
  draw(...events);
  const el = document.createElement("div");
  const { top, replies, notes } = threadMessages(p as never, "m1")!;
  el.append(...top, ...replies, ...notes);
  return el;
};
const lines = (el: HTMLElement) => [...el.querySelectorAll(".working")].map((w) => w.textContent);
const stands = (line: Partial<HandoffLine> | null) => tookHandoffs("p", line ? [{ id: "m1", stage: "sent", ask: false, ...line }] : []);

beforeEach(() => {
  state.projects = [p] as never;
  state.role = "host";
  const agent = (name: string, role: string, active: string | null) => ({ name, role, state: active ? "busy" : "idle", active });
  state.statusReadAt = new Map([["p", Date.now()]]);
  state.status = new Map([["p", { kitchen_id: "k", agents: [agent("sous", "sous", "t2"), agent("researcher-1", "researcher", null)] }]]) as never;
});
afterEach(() => {
  stands(null);
  tookFrontText({ thread: "p", id: "m1", text: null });
  state.status = new Map();
  state.statusReadAt = new Map();
  vi.restoreAllMocks();
});

it("shows one line on the handoff in place of every other waiting line", () => {
  stands({ stage: "sent", to: "researcher-1" });
  const el = draw(reply("front-m1", false, "Passing it on."));
  expect(lines(el)).toEqual(["Sent to Researcher 1 · not picked up yet"]);
  expect(el.querySelector(".msg.me .received")?.textContent).toBe("Received");
  stands({ stage: "findings_in", to: "researcher-1", lead_ticket: "t2" });
  expect(lines(draw(reply("front-m1", false, "Passing it on.")))).toEqual(["Dragon is finishing the answer"]);
  stands({ stage: "sent", to: "sous" });
  expect(lines(draw())).toEqual(["Sent to Dragon · not picked up yet"]);
});

it("shows a reply only in its message's thread, counted under the message, and the lead's answer after it", () => {
  const said = (el: HTMLElement) => [...el.querySelectorAll(".msg.under-ask .reply-body")].map((x) => x.textContent);
  for (const whole of [false, true]) {
    const quick = reply("front-m1", whole, "Passing it on.");
    const channel = draw(quick);
    expect(said(channel)).toEqual([]);
    expect(channel.querySelectorAll(".msg")).toHaveLength(1);
    expect(channel.querySelector(".thread-bar b")?.textContent).toBe("1 reply");
    const answered = [quick, reply("m1.md", true, "It was the badge.", { at: at + 2_000 })];
    expect(said(draw(...answered))).toEqual([]);
    expect(draw(...answered).querySelector(".thread-bar b")?.textContent).toBe("2 replies");
    expect(said(thread(...answered))).toEqual(["Passing it on.", "It was the badge."]);
    // An ordinary message there, not an update on the work.
    expect(thread(quick).querySelector(".msg.under-ask")!.classList.contains("progress")).toBe(false);
  }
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
  // Last in the thread, and never in the channel.
  const written = () => [...thread(reply("m1.1.md", false, "Looking.")).querySelectorAll(".msg")].at(-1)!;
  expect(said("Passing")).toBe(true);
  expect(partial(thread())).toBe("Passing");
  expect(partial(draw())).toBeUndefined();
  expect(written().classList.contains("being-written")).toBe(true);
  expect(said("Passing it")).toBe(true);
  expect(partial(thread())).toBe("Passing it");
  expect(said(null)).toBe(true);
  expect(partial(thread())).toBeUndefined();
  said("Passing it");
  // An agent's own progress doesn't take its place; the front line's whole reply does.
  expect(partial(thread(reply("m1.1.md", false, "Looking.")))).toBe("Passing it");
  expect(partial(thread(reply("front-m1", false, "Passing it on.")))).toBeUndefined();
  said("Passing it");
  expect(partial(thread({ type: "cancelled", id: "m1", at: at + 1 }))).toBeUndefined();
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

it("heads the front line's reply with the lead, who it speaks as, on a message to another agent", () => {
  Object.assign(sent, { cook: "eng1", label: "eng1" });
  const by = (el: HTMLElement) => [...el.querySelectorAll(".msg.under-ask .who b")].map((b) => b.textContent);
  try {
    Object.assign((state.status.get("p") as { agents: object[] }).agents[0], { backend: "claude" });
    const face = (el: HTMLElement) => el.querySelector(".msg.under-ask .who [aria-label]")?.getAttribute("aria-label");
    tookFrontText({ thread: "p", id: "m1", text: "Passing" });
    expect(by(thread())).toEqual(["Dragon"]);
    expect(face(thread())).toMatch(/Claude/);
    // As the Mac saves it, with who wrote it. It is no researcher's findings.
    stands({ stage: "sent", to: "eng1", since: at });
    const el = thread(reply("front-m1", false, "Passing it on.", { from: "Dragon" }));
    expect(by(el)).toEqual(["Dragon"]);
    expect(face(el)).toMatch(/Claude/);
    // So does the lead's own answer under its name, once it has the findings.
    const answer = draw(reply("m1.2.md", true, "It was the relay.", { from: "Dragon" }));
    expect(answer.querySelector(".thread-bar .kind")?.getAttribute("aria-label")).toBe("Dragon");
    // The lead's face stays on what it wrote under an earlier name.
    expect(face(thread(reply("front-m1", false, "Passing it on.", { from: "Phoenix" })))).toMatch(/Claude/);
    expect(lines(el)).toEqual(["eng1 isn't in this project's swarm any more"]);
    // It doesn't say that whoever the lead gave the message on to has found the answer.
    stands({ stage: "sent", to: "sous", given: { to: "researcher-1", since: at } });
    const receipt = reply("m1.1.md", false, "<!-- yoke:front-desk-receipt -->@researcher-1 is on it.", { from: undefined });
    expect(lines(draw(receipt, reply("front-m1", false, "Passing it on.", { from: "Dragon" }))).at(-1)).toBe("Dragon passed this to Researcher 1");
  } finally {
    Object.assign(sent, { cook: undefined, label: "Dragon" });
  }
});

it("draws the reply being written as it will be once saved: dark when it speaks to you, and set apart when it names you", () => {
  const loud = (el: HTMLElement) => ["needs-person", "names-you"].filter((c) => el.querySelector(".msg.under-ask")!.classList.contains(c));
  for (const [text, marks] of [["When did it start?", ["needs-person"]], ["Passing it on.", []], ["@all it is down.", ["needs-person", "names-you"]]] as const) {
    tookFrontText({ thread: "p", id: "m1", text });
    const written = thread();
    expect(written.querySelector(".being-written")).not.toBeNull();
    expect(loud(written), text).toEqual(marks);
    expect(loud(thread(reply("front-m1", false, text))), text).toEqual(marks);
  }
});

it("says that an agent left, and offers Cancel where nothing can take the message back from it", () => {
  const press = (el: HTMLElement) => [...el.querySelectorAll(".working .link")].map((b) => b.textContent);
  const roster = state.status.get("p") as { agents: object[] };
  const left = "eng1 isn't in this project's swarm any more";
  sent.at = Date.now() - 20 * 60_000;
  // Yoke has nothing more to ask by itself, so the wait counts as slow.
  chat.stillAsking.set("p", new Set());
  try {
    for (const line of [{ stage: "sent" }, { stage: "sent", ask: true }, { stage: "unconfirmed", ask: true }] as const) {
      stands({ ...line, to: "eng1", unseen: true, since: sent.at });
      expect(lines(draw()), line.stage).toEqual([`${left}Cancel`]);
      expect(press(draw())).toEqual(["Cancel"]);
    }
    // Yoke takes a file back and gives it to the lead by itself, or when asked.
    stands({ stage: "sent", to: "eng1", since: state.statusReadAt.get("p")! - 1000 });
    expect(lines(draw())).toEqual([left]);
    stands({ stage: "unconfirmed", to: "eng1", ask: true, since: sent.at });
    expect(press(draw())).toEqual(["Ask again"]);
    // Nor does it take back one the lead gave on itself.
    stands({ stage: "picked_up", to: "sous", given: { to: "eng1", since: sent.at } });
    expect(lines(draw(reply("m1.1.md", false, "<!-- yoke:front-desk-receipt -->@eng1 is on it."))).at(-1)).toBe(`${left}Cancel`);
    // One a usage limit just moved it to, or the lead just gave it to, may have joined since the
    // swarm was last read.
    const joined = Date.now() - 1000;
    state.statusReadAt.set("p", joined);
    stands({ stage: "picked_up", to: "eng1-moved", unseen: true, since: joined });
    expect(lines(draw())).toEqual(["With eng1-moved"]);
    stands({ stage: "picked_up", to: "sous", given: { to: "eng2", since: joined } });
    expect(lines(draw(reply("m1.1.md", false, "<!-- yoke:front-desk-receipt -->@eng2 is on it."))).at(-1)).toBe("Dragon passed this to eng2");
    state.statusReadAt.set("p", Date.now());
    // A swarm not read yet says nothing of who is in it.
    const agents = roster.agents;
    roster.agents = [];
    stands({ stage: "sent", to: "eng1", unseen: true, since: state.statusReadAt.get("p")! - 1000 });
    expect(lines(draw())).toEqual(["Sent to eng1"]);
    roster.agents = [...agents, { name: "eng1", role: "eng", state: "idle", active: null }];
    expect(lines(draw())).toEqual(["Sent to eng1"]);
  } finally {
    chat.stillAsking.delete("p");
    sent.at = at;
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

it("says who a message waits on in each state it can be in", () => {
  const roster = (state.status.get("p") as { agents: { name: string; state: string; active: string | null; blocked?: object }[] }).agents;
  const [lead, researcher] = roster;
  const RECEIPT = "<!-- yoke:front-desk-receipt -->";
  const WENT = "Dragon passed this to @researcher-1.", STAYS = "No researcher could take this, so the project lead will answer it.";
  const HOUR = 3600_000, MIN = 60_000;
  const passed = "Dragon passed this to Researcher 1";
  const given = { stage: "picked_up", to: "sous", given: { to: "researcher-1", since: 0 } } as const;
  const held = { reason: "needs approval" };
  type Row = [string, Partial<HandoffLine>, { ago?: number; had?: number | null; blocked?: "lead" | "researcher"; note?: string }, string, string[]];
  const rows: Row[] = [
    ["sent", { stage: "sent", to: "sous" }, {}, "Sent to Dragon · not picked up yet", []],
    ["sent, slow", { stage: "sent", to: "sous" }, { ago: HOUR }, "Sent to Dragon · not picked up yet · no answer after 10 minutes", ["Ask again"]],
    // The agent has only just been given what was written long ago, or none has.
    ["sent late", { stage: "sent", to: "sous" }, { ago: HOUR, had: MIN }, "Sent to Dragon · not picked up yet", []],
    ["picked up late", { stage: "picked_up", to: "sous" }, { ago: HOUR, had: MIN }, "With Dragon", []],
    ["picked up, just under", { stage: "picked_up", to: "sous" }, { ago: HOUR, had: 10 * MIN - 5_000 }, "With Dragon", []],
    ["given on late", given, { note: WENT, ago: HOUR, had: MIN }, passed, []],
    ["findings, asked late", { stage: "findings_in", to: "researcher-1" }, { ago: HOUR, had: MIN }, "Findings are in, waiting for Dragon", []],
    ["findings, not asked yet", { stage: "findings_in", to: "researcher-1" }, { ago: HOUR, had: null }, "Findings are in, waiting for Dragon", []],
    // A usage limit moved it: the lead passed it to another.
    ["given on, then moved", { ...given, given: { ...given.given, moved: true } }, { note: WENT }, "With Researcher 1", []],
    ["sent, slow, blocked", { stage: "sent", to: "sous" }, { ago: HOUR, blocked: "lead" }, "Waiting for Dragon, who is blocked · no answer after 10 minutes", ["Ask again"]],
    ["words, slow", { stage: "sent", to: "researcher-1", unseen: true }, { ago: HOUR }, "Sent to Researcher 1 · no answer after 10 minutes", ["Ask again"]],
    ["file gone", { stage: "sent", to: "researcher-1", ask: true }, {}, "Sent to Researcher 1 · Yoke can't tell if it was picked up", ["Ask again"]],
    ["picked up", { stage: "picked_up", to: "sous" }, {}, "With Dragon", []],
    ["picked up, slow", { stage: "picked_up", to: "sous" }, { ago: HOUR }, "With Dragon · no answer after 10 minutes", ["Ask again"]],
    ["given on", given, { note: WENT }, passed, []],
    ["given on, blocked lead", given, { note: WENT, blocked: "lead" }, passed, []],
    ["given on, blocked agent", given, { note: WENT, blocked: "researcher" }, "Waiting for Researcher 1, who is blocked", []],
    ["given on, slow", given, { note: WENT, ago: HOUR }, `${passed} · no answer after 10 minutes`, []],
    ["given on, quiet lead", { ...given, ask: true }, { note: WENT, ago: HOUR }, `${passed} · no answer after 10 minutes`, []],
    ["given on from the findings, slow", { ...given, stage: "findings_in" }, { note: WENT, ago: HOUR }, `${passed} · no answer after 10 minutes`, []],
    ["given on from the findings", { ...given, stage: "findings_in" }, { note: WENT }, passed, []],
    ["given on, then taken by another", { stage: "picked_up", to: "researcher-1" }, { note: WENT }, "With Researcher 1", []],
    // Nobody could take it, so the lead still has it.
    ["not given on", { stage: "picked_up", to: "sous" }, { note: STAYS }, "With Dragon", []],
    ["not given on, blocked lead", { stage: "picked_up", to: "sous" }, { note: STAYS, blocked: "lead" }, "Waiting for Dragon, who is blocked", []],
    ["not given on, quiet lead", { stage: "picked_up", to: "sous", ask: true }, { note: STAYS, ago: HOUR }, "With Dragon · no answer after 10 minutes", ["Ask again"]],
    // Its findings are in the thread, so the lead has it again.
    ["findings on what was given on", given, {}, "With Dragon", []],
    ["findings, slow", { stage: "findings_in", to: "researcher-1" }, { ago: HOUR }, "Findings are in, waiting for Dragon · no answer after 10 minutes", []],
    ["findings, quiet lead", { stage: "findings_in", to: "researcher-1", ask: true }, { ago: HOUR }, "Findings are in, but Dragon hasn't answered · no answer after 10 minutes", ["Ask again"]],
    ["findings, being answered, slow", { stage: "findings_in", to: "researcher-1", lead_ticket: "t2" }, { ago: HOUR }, "Dragon is finishing the answer", []],
    ["findings, blocked agent", { stage: "findings_in", to: "researcher-1" }, { blocked: "researcher" }, "Findings are in, waiting for Dragon", []],
    // Nobody has it yet, so nobody is late with an answer.
    ["saved, slow", { stage: "saved", to: "researcher-1" }, { ago: HOUR }, "Waiting to go to Researcher 1", []],
    ["replying, slow", { stage: "replying" }, { ago: HOUR }, "Dragon is replying", []],
  ];
  chat.stillAsking.set("p", new Set() as never);
  try {
    for (const [what, line, { ago = 0, had = ago, blocked, note }, words, buttons] of rows) {
      lead.blocked = blocked === "lead" ? held : undefined;
      researcher.blocked = blocked === "researcher" ? held : undefined;
      sent.at = at - ago;
      const since = had === null ? undefined : Date.now() - had;
      stands({ ...line, since, ...(line.given ? { given: { ...line.given, since: since! } } : {}) });
      const el = draw(...(note ? [reply("r1.md", false, `${RECEIPT}${note}`)] : []));
      const row = el.querySelector(".working");
      expect(row?.querySelector("span:not(.dots):not([class])")?.textContent, what).toBe(words);
      expect([...el.querySelectorAll(".working .link")].map((b) => b.textContent), what).toEqual(buttons);
      expect(el.querySelectorAll(".working"), what).toHaveLength(1);
    }
  } finally {
    sent.at = at;
    chat.stillAsking.delete("p");
  }
});

it("offers Cancel on one that never went to the host alone", () => {
  const never = { type: "delivery", id: "m1", at, attempt: 1, state: "refused" };
  const cancels = () => [...draw(never).querySelectorAll(".working .link")].filter((b) => b.textContent === "Cancel").length;
  expect(cancels()).toBe(1);
  state.role = "guest";
  expect(cancels()).toBe(0);
});

it("doesn't tell an invited person that a message the front line passed on is still to be picked up", () => {
  const passedOn = reply("front-m1", false, "Passing it on.");
  const roster = (state.status.get("p") as { agents: { state: string }[] }).agents;
  roster[0].state = "idle";
  // Without the host's own reading of the handoff, which stays on the host's Mac.
  for (const [to, name] of [[{}, "Dragon"], [{ cook: "researcher-1", label: "researcher-1" }, "researcher-1"]] as const) {
    Object.assign(sent, to);
    try {
      expect(lines(draw())[0]).toContain(`Waiting for ${name} to pick it up`);
      expect(lines(draw(passedOn))[0]).toContain(`Waiting for ${name}`);
      expect(lines(draw(passedOn))[0]).not.toContain("pick it up");
    } finally {
      Object.assign(sent, { cook: undefined, label: "Dragon" });
    }
  }
});

it("says Received on the project server only while a message waits on an agent", () => {
  const to = (toAgent: object) => {
    Object.assign(sent, { author: { id: "g1", name: "Sam", role: "guest" }, ...toAgent });
    return draw().querySelectorAll(".received").length;
  };
  const joined = { room: "p", member: "g1", name: "Sam", connected: true, host_online: true, admitted: true, removed: false, problem: null, omitted_beads: 0, outbox: [], channels: [] };
  try {
    Object.assign(state, { joined: [joined] });
    expect(to({})).toBe(1);
    Object.assign(state, { joined: [{ ...joined, server: { requests: {}, mine: false, people: [] } }] });
    expect(to({})).toBe(0);
    expect(to({ cook: "eng1", label: "eng1" })).toBe(1);
  } finally {
    Object.assign(state, { joined: null });
    Object.assign(sent, { author: undefined, cook: undefined, label: "Dragon" });
  }
});
