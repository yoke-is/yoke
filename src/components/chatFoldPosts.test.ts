// @vitest-environment happy-dom
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { encodeReply } from "../replyLogic";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: { name: "Sam", outbox: [] }, projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("./liveView", () => ({ openLive: vi.fn(), liveCook: () => null, liveView: () => null }));
vi.mock("./promptRail", () => ({ promptRail: () => ({ el: document.createElement("div"), update: () => {}, layout: () => {}, back: () => {} }) }));
afterEach(async () => {
  app.state.status.clear(); app.state.projects = [];
  const { chat } = await import("../chat");
  chat.threads.delete("p");
});
beforeAll(async () => { await import("./chatView"); }, 60_000);
const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const lead = { name: "AD", role: "sous" as const, backend: "claude", state: "busy", active: null };
const asked = (id: string, at: number, text: string, author?: object) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...(author ? { author } : {}) });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });

async function setup(events: unknown[]) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [lead] });
  chat.threads.set("p", events as never);
  const draw = () => chatView(project);
  return { chat, draw };
}

const post = (id: string, at: number, text: string) => ({ type: "posted", id, at, file: `${id}.md`, text });
const NEWS = [post("n1", 30, "Version 1 is out."), post("n2", 31, "Version 2 is out."), post("n3", 32, "Version 3 is out.")];
const foldsIn = (el: Element) => [...el.querySelectorAll<HTMLDetailsElement>("details.chat-fold")];
const keysIn = (el: Element) => [...el.querySelectorAll("[data-msg]")].map((m) => m.getAttribute("data-msg"));

it("folds what agents posted unasked under one line between people's messages, but the newest", async () => {
  const { draw } = await setup([...NEWS, asked("a", 40, "Thanks"), answer("a", 41, "Any time."), post("n4", 50, "Version 4 is out.")]);
  const el = draw();
  const folds = foldsIn(el);
  expect(folds.map((f) => [f.querySelector("summary")!.textContent, f.open, keysIn(f)])).toEqual([["2 agent updates \u00b7 AD", false, ["n1#0", "n2#0"]]]);
  expect(folds[0].querySelector('.kind[aria-label="Claude Code"]')).not.toBeNull();
  // Order is kept, and nothing people wrote or were answered is folded.
  expect(keysIn(el)).toEqual(["n1#0", "n2#0", "n3#0", "a", "n4#0"]);
  for (const key of ["n3#0", "a", "n4#0"]) expect(el.querySelector(`[data-msg="${key}"]`)!.closest("details"), key).toBeNull();
});

it("keeps a post with a thread in view, with the line that says who replied", async () => {
  const reply = { ...asked("r", 35, "Nice"), context: encodeReply({ id: "n2", source: "posted|n2", from: "AD", text: "Version 2 is out." }) };
  const { draw } = await setup([...NEWS, post("n4", 33, "Version 4 is out."), reply, answer("r", 36, "Thanks.")]);
  const el = draw();
  const bar = el.querySelector(".thread-bar")!;
  expect(bar.textContent).toContain("2 replies");
  expect(bar.closest("details")).toBeNull();
  expect(bar.previousElementSibling!.getAttribute("data-msg")).toBe("n2#0");
  expect(foldsIn(el).map(keysIn)).toEqual([["n1#0"], ["n3#0"]]);
});

it("keeps a settled question that has a thread in view, its note with it", async () => {
  const ask = post("q", 20, "<!-- yoke:needs-answer -->\nMonthly or yearly pricing?");
  const reply = { ...asked("r", 25, "Yearly"), context: encodeReply({ id: "q", source: "posted|q", from: "AD", text: "Monthly or yearly pricing?" }) };
  const { draw } = await setup([ask, reply, ...NEWS, post("n5", 60, "Going with yearly.\n\n<!-- yoke:resolved msg-q -->")]);
  const el = draw();
  expect(el.querySelector('[data-msg="q#0"]')!.closest("details")).toBeNull();
  expect(el.querySelector(".settled")!.closest("details")).toBeNull();
  expect(foldsIn(el).map(keysIn)).toEqual([["n1#0", "n2#0", "n3#0"]]);
});

it("keeps a posted question in view until it is settled, then folds it with its note", async () => {
  const ask = post("q", 20, "<!-- yoke:needs-answer -->\nMonthly or yearly pricing?");
  const { chat, draw } = await setup([ask, ...NEWS]);
  expect(draw().querySelector('[data-msg="q#0"]')!.closest("details")).toBeNull();
  chat.threads.set("p", [ask, ...NEWS, post("n5", 60, "Going with yearly.\n\n<!-- yoke:resolved msg-q -->")] as never);
  const fold = draw().querySelector('[data-msg="q#0"]')!.closest("details")!;
  expect(fold.querySelector(".settled")).not.toBeNull();
  expect(keysIn(fold)).toEqual(["q#0", "n1#0", "n2#0", "n3#0"]);
});

it("keeps a line of folded posts across a redraw, and one opened stays open as more join it", async () => {
  const { chat, draw } = await setup(NEWS);
  document.body.replaceChildren(draw());
  const fold = foldsIn(document.body)[0];
  draw();
  await vi.waitFor(() => expect(foldsIn(document.body)[0]).toBe(fold));
  fold.querySelector("summary")!.click();
  chat.threads.set("p", [...NEWS, post("n4", 50, "Version 4 is out.")] as never);
  draw();
  await vi.waitFor(() => expect(keysIn(foldsIn(document.body)[0])).toEqual(["n1#0", "n2#0", "n3#0"]));
  expect(foldsIn(document.body)[0].open).toBe(true);
  document.body.replaceChildren();
});

it("keeps the rest of an opened line open when a post in it gets a thread", async () => {
  // Each case has posts of its own, since an opened line is remembered.
  for (const [c, how, threaded, rest] of [["x", "pressed", 1, [["x2#0", "x3#0"]]], ["y", "pressed", 2, [["y1#0"], ["y3#0"]]], ["z", "shown", 1, [["z2#0", "z3#0"]]]] as const) {
    const news = [1, 2, 3, 4].map((n) => post(`${c}${n}`, 30 + n, `Version ${n} is out.`));
    const { chat, draw } = await setup(news);
    document.body.replaceChildren(draw());
    expect(foldsIn(document.body).map((f) => [keysIn(f), f.open])).toEqual([[[`${c}1#0`, `${c}2#0`, `${c}3#0`], false]]);
    if (how === "pressed") document.querySelector<HTMLElement>(".chat-fold summary")!.click();
    else {
      const { showInChat } = await import("./chatView");
      showInChat("p", `${c}2#0`);
      draw();
    }
    await vi.waitFor(() => expect(foldsIn(document.body)[0].open).toBe(true));
    const reply = { ...asked(`${c}r`, 60, "Nice"), context: encodeReply({ id: `${c}${threaded}`, source: `posted|${c}${threaded}`, from: "AD", text: "Version is out." }) };
    chat.threads.set("p", [...news, reply] as never);
    draw();
    await vi.waitFor(() => expect(document.querySelector(".thread-bar")).not.toBeNull());
    expect(foldsIn(document.body).map((f) => [keysIn(f), f.open]), `${how}, post ${threaded}`).toEqual(rest.map((keys) => [keys, true]));
    document.body.replaceChildren();
  }
});

it("doesn't fold a post the reader has on screen", async () => {
  const { chat, draw } = await setup(NEWS);
  document.body.replaceChildren(draw());
  const rect = (el: Element, top: number, bottom: number) => { el.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }); };
  rect(document.querySelector(".thread")!, 0, 500);
  const newest = document.querySelector('[data-msg="n3#0"]')!;
  rect(newest, 100, 200);
  chat.threads.set("p", [...NEWS, post("n4", 50, "Version 4 is out.")] as never);
  draw();
  await vi.waitFor(() => expect(document.querySelector('[data-msg="n4#0"]')).not.toBeNull());
  expect(newest.closest("details")).toBeNull();
  // Once it has left the screen, the next redraw folds it.
  rect(newest, -300, -200);
  chat.threads.set("p", [...NEWS, post("n4", 50, "Version 4 is out."), post("n5", 51, "Version 5 is out.")] as never);
  draw();
  await vi.waitFor(() => expect(newest.closest("details")).not.toBeNull());
  document.body.replaceChildren();
});

it("doesn't fold a question on screen as it is settled, though its note draws it anew", async () => {
  const ask = post("q", 20, "<!-- yoke:needs-answer -->\nMonthly or yearly pricing?");
  const { chat, draw } = await setup([ask, ...NEWS]);
  document.body.replaceChildren(draw());
  const rect = (el: Element, top: number, bottom: number) => { el.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }); };
  rect(document.querySelector(".thread")!, 0, 500);
  rect(document.querySelector('[data-msg="q#0"]')!, 100, 200);
  chat.threads.set("p", [ask, ...NEWS, post("n5", 60, "Going with yearly.\n\n<!-- yoke:resolved msg-q -->")] as never);
  draw();
  await vi.waitFor(() => expect(document.querySelector(".settled")).not.toBeNull());
  expect(document.querySelector('[data-msg="q#0"]')!.closest("details")).toBeNull();
  document.body.replaceChildren();
});

it("doesn't fold a settled question while only its note is on screen", async () => {
  const ask = post("q", 20, "<!-- yoke:needs-answer -->\nMonthly or yearly pricing?");
  const settledBy = post("n0", 25, "Going with yearly.\n\n<!-- yoke:resolved msg-q -->");
  const { chat, draw } = await setup([ask]);
  document.body.replaceChildren(draw());
  const rect = (el: Element, top: number, bottom: number) => { el.getBoundingClientRect = () => ({ top, bottom, left: 0, right: 0, width: 0, height: bottom - top, x: 0, y: top, toJSON: () => ({}) }); };
  rect(document.querySelector(".thread")!, 0, 500);
  rect(document.querySelector('[data-msg="q#0"]')!, 100, 200);
  chat.threads.set("p", [ask, settledBy] as never);
  draw();
  await vi.waitFor(() => expect(document.querySelector(".settled")).not.toBeNull());
  rect(document.querySelector('[data-msg="q#0"]')!, -100, -5);
  rect(document.querySelector(".settled")!, 5, 25);
  chat.threads.set("p", [ask, settledBy, ...NEWS] as never);
  draw();
  await vi.waitFor(() => expect(document.querySelector('[data-msg="n3#0"]')).not.toBeNull());
  expect(document.querySelector(".settled")!.closest("details")).toBeNull();
  document.body.replaceChildren();
});
