// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), state: { role: "host", joined: { name: "Sam", outbox: [] }, projects: [] as unknown[], selected: "p", status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("./liveView", () => ({ openLive: vi.fn(), liveCook: () => null, liveView: () => null }));
vi.mock("./promptRail", () => ({ promptRail: () => ({ el: document.createElement("div"), update: () => {}, layout: () => {}, back: () => {} }) }));
afterEach(async () => {
  app.state.status.clear(); app.state.projects = [];
  const { chat } = await import("../chat");
  chat.threads.delete("p");
});
beforeAll(async () => { await import("./threadTestHelpers"); }, 60_000);
const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const lead = { name: "AD", role: "sous" as const, backend: "claude", state: "busy", active: null };
const asked = (id: string, at: number, text: string, author?: object) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...(author ? { author } : {}) });
const progress = (id: string, n: number, text: string) => ({ type: "reply", id, at: 10 + n, file: `${id}.${n}.md`, seq: n, is_final: false, text });
const answer = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });

async function setup(events: unknown[]) {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  app.state.projects = [project];
  app.state.status.set("p", { kitchen_id: "k", agents: [lead] });
  chat.threads.set("p", events as never);
  const draw = () => chatView(project);
  return { chat, draw };
}

const updates = [progress("a", 1, "Reading the page."), progress("a", 2, "Drafting the copy."), progress("a", 3, "Checking links.")];

it("folds an answered ask's routine updates under one line, the answer below it with who gave it", async () => {
  const { draw } = await setup([asked("a", 1, "Write the launch page"), ...updates, answer("a", 20, "Done: the page is ready.")]);
  const el = draw();
  const fold = el.querySelector<HTMLDetailsElement>("details.chat-fold")!;
  expect(fold.querySelector("summary")!.textContent).toBe("3 agent updates · AD");
  expect(fold.querySelector('.kind[aria-label="Claude Code"]')).not.toBeNull();
  expect(fold.open).toBe(false);
  expect([...fold.querySelectorAll("[data-msg]")].map((m) => m.getAttribute("data-msg"))).toEqual(["a#0", "a#1", "a#2"]);
  const final = el.querySelector('[data-msg="a#3"]')!;
  expect(final.closest("details")).toBeNull();
  expect(final.querySelector(".who b")!.textContent).toBe("AD");
  expect(final.querySelector(".who .answer-role")!.textContent).toBe("Concierge");
  // The person's message is never folded.
  expect(el.querySelector('[data-msg="a"]')!.closest("details")).toBeNull();
});

it("shows a lone update until its answer comes, then folds it, leaving another ask's update in view", async () => {
  const both = [asked("a", 1, "Write the launch page"), asked("b", 2, "Fix the logo"), progress("a", 1, "Reading the page."), progress("b", 1, "Opening the logo.")];
  const { chat, draw } = await setup(both);
  const before = draw();
  for (const key of ["a#0", "b#0"]) expect(before.querySelector(`[data-msg="${key}"]`)!.closest("details"), key).toBeNull();
  chat.threads.set("p", [...both, answer("a", 20, "The page is ready.")] as never);
  const el = draw();
  const folds = [...el.querySelectorAll<HTMLDetailsElement>("details.chat-fold")];
  expect(folds.map((d) => [d.querySelector("summary")!.textContent, d.open])).toEqual([["1 agent update \u00b7 AD", false]]);
  expect(el.querySelector('[data-msg="a#0"]')!.closest("details")).toBe(folds[0]);
  for (const key of ["a#1", "b#0"]) expect(el.querySelector(`[data-msg="${key}"]`)!.closest("details"), key).toBeNull();
});

it("keeps the latest status in view while work runs, and a question among the updates", async () => {
  const { draw } = await setup([asked("a", 1, "Write the launch page"), ...updates, progress("a", 4, "Monthly or yearly pricing?"), progress("a", 5, "Still drafting."), progress("a", 6, "Polishing.")]);
  const el = draw();
  const folded = [...el.querySelectorAll("details.chat-fold")].map((d) => [...d.querySelectorAll("[data-msg]")].map((m) => m.getAttribute("data-msg")));
  expect(folded).toEqual([["a#0", "a#1", "a#2"]]);
  for (const key of ["a#3", "a#4", "a#5"]) expect(el.querySelector(`[data-msg="${key}"]`)!.closest("details")).toBeNull();
});

it("never folds across two people's asks", async () => {
  const kim = { id: "m2", name: "Kim", role: "guest" };
  const { draw } = await setup([asked("a", 1, "Write the launch page"), asked("b", 2, "Fix the logo", kim), ...updates, answer("a", 20, "Done."), progress("b", 7, "Opening the logo."), progress("b", 8, "Resizing it."), answer("b", 30, "Fixed.")]);
  const el = draw();
  const folds = [...el.querySelectorAll("details.chat-fold")].map((d) => [...d.querySelectorAll("[data-msg]")].map((m) => m.getAttribute("data-msg")!.split("#")[0]));
  expect(folds).toEqual([["a", "a", "a"], ["b", "b"]]);
});

it("stays open, with the keyboard on it, through a redraw that brings a new update", async () => {
  const { chat, draw } = await setup([asked("a", 1, "Write the launch page"), ...updates, progress("a", 4, "Still drafting.")]);
  const host = document.createElement("div");
  document.body.append(host);
  host.replaceChildren(draw());
  const fold = host.querySelector<HTMLDetailsElement>("details.chat-fold")!;
  fold.open = true;
  fold.dispatchEvent(new Event("toggle"));
  fold.querySelector("summary")!.focus();
  chat.threads.set("p", [...chat.threads.get("p")!, progress("a", 5, "Polishing.")] as never);
  const { keepingFocus } = await import("../dom");
  keepingFocus(() => host.replaceChildren(draw()));
  const again = host.querySelector<HTMLDetailsElement>("details.chat-fold")!;
  expect(again.querySelector("summary")!.textContent).toBe("4 agent updates · AD");
  expect(again.open).toBe(true);
  expect(document.activeElement).toBe(again.querySelector("summary"));
  host.remove();
});

it("stays open when the answer joins it to an earlier line, and closes when pressed", async () => {
  const working = [asked("joined", 1, "Write the launch page"), progress("joined", 2, "Drafting the copy."), progress("joined", 3, "Checking links."), progress("joined", 4, "Polishing.")];
  const { chat, draw } = await setup(working);
  const fold = () => { const all = draw().querySelectorAll<HTMLDetailsElement>("details.chat-fold"); expect(all).toHaveLength(1); return all[0]; };
  const first = fold();
  expect([...first.querySelectorAll("[data-msg]")].map((m) => m.getAttribute("data-msg"))).toEqual(["joined#0", "joined#1"]);
  first.open = true;
  first.dispatchEvent(new Event("toggle"));
  // The first update is read last, along with the answer.
  const answered = [working[0], progress("joined", 1, "Reading the page."), ...working.slice(1), answer("joined", 20, "Done.")];
  chat.threads.set("p", answered as never);
  const joined = fold();
  expect(joined.querySelectorAll("[data-msg]")).toHaveLength(4);
  expect(joined.open).toBe(true);
  joined.open = false;
  joined.dispatchEvent(new Event("toggle"));
  // A late update has the message drawn again: an unchanged one keeps its elements.
  chat.threads.set("p", [...answered, progress("joined", 5, "Tidying up.")] as never);
  const again = fold();
  expect(again.querySelectorAll("[data-msg]")).toHaveLength(5);
  expect(again.open).toBe(false);
});

it("opens the fold that holds a message asked for from elsewhere", async () => {
  const { draw } = await setup([asked("a", 1, "Write the launch page"), ...updates, answer("a", 20, "Done.")]);
  const { showInChat } = await import("./threadTestHelpers");
  draw();
  showInChat("p", "a#1");
  const el = draw();
  expect(el.querySelector('[data-msg="a#1"]')!.closest<HTMLDetailsElement>("details.chat-fold")!.open).toBe(true);
});

it("labels an answer by who in the roster gave it, and not at all when the roster doesn't say", async () => {
  const toCook = { ...asked("c", 1, "Fix the footer"), cook: "cx-g", label: "cx-g" };
  const toGone = { ...asked("d", 2, "Fix the header"), cook: "old-agent", label: "old-agent" };
  const { draw } = await setup([toCook, answer("c", 3, "Fixed."), toGone, answer("d", 4, "Fixed too.")]);
  app.state.status.set("p", { kitchen_id: "k", agents: [lead, { name: "cx-g", role: "cook", backend: "codex", state: "idle", active: null }] });
  const el = draw();
  expect(el.querySelector('[data-msg="c#0"] .answer-role')!.textContent).toBe("Agent");
  expect(el.querySelector('[data-msg="d#0"] .answer-role')).toBeNull();
});

it("shows each answer's agent kind beside its name, and none when the roster doesn't have the agent", async () => {
  const toCook = { ...asked("c", 1, "Fix the footer"), cook: "cx-g", label: "cx-g" };
  const toGone = { ...asked("d", 3, "Fix the header"), cook: "old-agent", label: "old-agent" };
  const { draw } = await setup([asked("a", 0, "Write the page"), answer("a", 1, "Done."), toCook, answer("c", 2, "Fixed."), toGone, answer("d", 4, "Fixed too.")]);
  app.state.status.set("p", { kitchen_id: "k", agents: [lead, { name: "cx-g", role: "cook", backend: "codex", state: "idle", active: null }] });
  const el = draw();
  const kind = (key: string) => el.querySelector(`[data-msg="${key}"] > .who > .kind`)?.getAttribute("aria-label");
  expect(["a#0", "c#0", "d#0"].map(kind)).toEqual(["Claude Code", "Codex", undefined]);
});

it("shows another person's words at 15 px with no bubble, and keeps the viewer's own in one", async () => {
  const kim = { id: "m2", name: "Kim", role: "guest" };
  const { draw } = await setup([asked("a", 1, "Write the page\n\n- first\n- second", kim), asked("b", 2, "And the logo")]);
  const style = document.createElement("style");
  style.textContent = readFileSync("src/theme.css", "utf8") + readFileSync("src/styles.css", "utf8");
  const thread = document.createElement("div");
  thread.className = "thread";
  thread.append(draw());
  document.head.append(style);
  document.body.append(thread);
  const look = (selector: string) => getComputedStyle(thread.querySelector(selector)!);
  expect(look('[data-msg="a"] .bubble p').fontSize).toBe("15px");
  expect(look('[data-msg="a"] .bubble ul').fontSize).toBe("15px");
  expect(look('[data-msg="a"] .bubble').backgroundColor).toBe("");
  expect(look('[data-msg="b"] .bubble').backgroundColor).toBe("#f3f2ee");
  thread.remove();
  style.remove();
});

it("keeps an answer that needs the person in full-strength type, and only that", async () => {
  const { draw } = await setup([
    asked("a", 1, "Write the page"), answer("a", 2, "The page is ready."),
    asked("b", 3, "Price it"), answer("b", 4, "<!-- yoke:needs-answer -->\nMonthly or yearly?"),
    asked("c", 5, "Check the site"), answer("c", 6, "<!-- yoke:urgent -->\nThe site is down."),
    asked("d", 7, "Merge the two asks"), answer("d", 8, "<!-- yoke:one-reading bead=task-7 a=msg-a b=msg-b -->\nOne page with prices."),
  ]);
  const el = draw();
  expect(["a#0", "b#0", "c#0", "d#0"].map((key) => el.querySelector(`[data-msg="${key}"]`)!.classList.contains("needs-person"))).toEqual([false, true, true, true]);
});
