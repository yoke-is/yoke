// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Person } from "../signin";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), selectedProject: () => p, state: { role: "host", projects: [p], selected: "p", view: "chat", joined: null as { member: string } | null, mode: { kind: "view" }, status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
const session = { person: null as Person | null };
vi.mock("../signin", () => ({ signedInPerson: () => session.person }));

/** The agent-to-agent chat log, opened for the test project. */
async function logPanel() {
  const log = await import("./agentChatLogPanel");
  if (!log.agentChatLogOpen("p")) log.toggleAgentChatLog("p");
  return (project: unknown) => log.agentChatLogPanel(project as never)!;
}

beforeEach(() => {
  const saved = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => saved.set(key, value) });
  vi.clearAllMocks();
  session.person = null;
  app.state.role = "host";
  app.state.joined = null;
  document.body.replaceChildren();
});

it("keeps routine agent lines out of the project chat and shows both directions in the agent-to-agent chat log", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const agentChatLogPanel = await logPanel();
  chat.threads.set("p", [
    { type: "sent", id: "human", at: 1, to: "p", label: "AD", text: "Coordinate this" },
    { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check **delivery**" },
    { type: "reply", id: "human", at: 3, file: "answer.md", seq: null, is_final: true, text: "Checking" },
    { type: "agent_chat", id: "b", at: 4, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: "Done" },
    { type: "posted", id: "post", at: 5, file: "update.md", text: "Update for you" },
  ]);
  const ids = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg);
  // Routine lines stay in the log; the chat says agents talked, in one row after the turn.
  const view = chatView(p as never);
  expect(ids(view)).toEqual(["human", "human#0", "run-a", "post#0"]);
  expect(view.querySelector(".agent-chat-summary")?.textContent).toBe("Agents exchanged 2 messages · Open log");
  expect(view.textContent).not.toContain("Check delivery");
  const panel = agentChatLogPanel(p as never);
  expect(panel.querySelector(".side-panel-head h3")?.textContent).toBe("Agent-to-agent chat log");
  expect(ids(panel)).toEqual(["a", "b"]);
  expect([...panel.querySelectorAll('.agent-chat .chat-agent-pill')].map((p) => p.textContent)).toEqual(["AD", "AP", "AP", "AD"]);
  document.body.replaceChildren(panel);
  const firstAgent = panel.querySelector<HTMLDetailsElement>('details.agent-chat')!;
  firstAgent.open = true;
  firstAgent.dispatchEvent(new Event("toggle"));
  expect(panel.querySelector('.agent-chat strong')?.textContent).toBe("delivery");
  expect(panel.querySelector('.agent-chat .cancel')).toBeNull();
  expect(chat.threads.get("p")).toHaveLength(5);
});

it("replaces the agent chats checkbox with a monitor button that opens and closes the log, by X and by Escape", async () => {
  const { toolbar } = await import("./toolbar");
  const log = await import("./agentChatLogPanel");
  if (log.agentChatLogOpen("p")) log.toggleAgentChatLog("p");
  const bar = toolbar();
  expect(bar.querySelector('input[type="checkbox"]')).toBeNull();
  expect(bar.textContent).not.toContain("Show agent chats");
  // The right of the bar, past the spacer, then Read aloud, then the host's Invite and Add agent.
  expect(bar.querySelector('.spacer ~ [aria-label="Agent-to-agent chat log"] + .read-aloud + .bar-acts')).not.toBeNull();
  const monitor = () => toolbar().querySelector<HTMLButtonElement>('button[aria-label="Agent-to-agent chat log"]')!;
  expect(monitor().getAttribute("aria-pressed")).toBe("false");
  expect(log.agentChatLogPanel(p as never)).toBeNull();
  monitor().click();
  expect(app.render).toHaveBeenCalled();
  expect(monitor().getAttribute("aria-pressed")).toBe("true");
  const open = log.agentChatLogPanel(p as never)!;
  expect(open.getAttribute("aria-label")).toBe("Agent-to-agent chat log");
  expect(open.querySelector(".side-panel-resize")).not.toBeNull();
  open.querySelector<HTMLButtonElement>('button[aria-label="Close Agent-to-agent chat log"]')!.click();
  expect(log.agentChatLogPanel(p as never)).toBeNull();
  monitor().click();
  document.body.replaceChildren(log.agentChatLogPanel(p as never)!);
  // The app's one Escape handler (shortcuts.ts closePanel) closes the newest side panel.
  const { closeSidePanel } = await import("./sidePanel");
  expect(closeSidePanel()).toBe(true);
  expect(log.agentChatLogPanel(p as never)).toBeNull();
  expect(monitor().getAttribute("aria-pressed")).toBe("false");
  // The button and the panel stay the same elements across redraws, so focus and a drag survive a poll.
  const button = monitor();
  button.focus();
  button.click();
  expect(monitor()).toBe(button);
  expect(log.agentChatLogPanel(p as never)).toBe(log.agentChatLogPanel(p as never));
  // A project that is gone takes its open log with it.
  log.dropAgentChatLogs(new Set());
  expect(log.agentChatLogOpen("p")).toBe(false);
});

it("separates unsigned guests from the local host", async () => {
  const { chatPreferencePerson } = await import("../agentChatPreference");
  expect(chatPreferencePerson()).toBe("local-host");
  app.state.role = "guest";
  app.state.joined = { member: "guest-1" };
  expect(chatPreferencePerson()).toBe("guest:guest-1");
});

it("keeps overlapping human turns grouped with agent conversations out of the chat", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  chat.threads.set("p", [
    { type: "sent", id: "first", at: 1, to: "p", label: "AD", text: "First question" },
    { type: "sent", id: "second", at: 3, to: "p", label: "AD", text: "Second question" },
    { type: "reply", id: "first", at: 5, file: "first.md", seq: null, is_final: true, text: "First answer" },
    { type: "reply", id: "second", at: 6, file: "second.md", seq: null, is_final: true, text: "Second answer" },
    { type: "agent_chat", id: "agent", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check it" },
  ]);
  const order = () => [...chatView(p as never).querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg);
  expect(order()).toEqual(["first", "first#0", "run-agent", "second", "second#0"]);
});

it("collapses routine activity to a native one-line summary and retains expansion through redraw", async () => {
  const { chat } = await import("../chat");
  const chatView = await logPanel();
  chat.threads.set("p", [{ type: "agent_chat", id: "collapsed", at: 1, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check **delivery**\n\nFull instructions" }]);
  document.body.replaceChildren(chatView(p as never));
  const details = document.querySelector<HTMLDetailsElement>('details.agent-chat')!;
  expect(details).not.toBeNull();
  expect(details.open).toBe(false);
  expect(details.querySelector('summary')?.textContent).toContain("Check delivery Full instructions");
  expect(details.querySelector('.agent-chat-body')?.textContent).toBe("");
  details.open = true;
  details.dispatchEvent(new Event("toggle"));
  expect(details.querySelector('.agent-chat-body strong')?.textContent).toBe("delivery");
  const summary = details.querySelector('summary')!;
  summary.focus();
  const { keepingFocus } = await import("../dom");
  keepingFocus(() => document.body.replaceChildren(chatView(p as never)));
  expect(document.querySelector('details.agent-chat')).toBe(details);
  expect(details.open).toBe(true);
  expect(document.activeElement).toBe(summary);
  session.person = { user_id: "different-person", name: "Sam", email: "", org: null, org_name: null };
  document.body.replaceChildren(chatView(p as never));
  expect(document.querySelector('details.agent-chat')).not.toBe(details);
  expect(document.querySelector<HTMLDetailsElement>('details.agent-chat')!.open).toBe(false);
  session.person = null;
  document.body.replaceChildren(chatView(p as never));
  expect(document.querySelector('details.agent-chat')).toBe(details);
  expect(details.open).toBe(true);
});

it("keeps marked needs-you agent lines expanded and full-color even when routine activity is hidden", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  chat.threads.set("p", [{ type: "agent_chat", id: "urgent", at: 1, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `_Unreviewed: its reviewer is unavailable._\n\n${NEEDS_ANSWER_MARKER}\nAP is waiting on a permission prompt on Pool House iMac` }]);
  const view = chatView(p as never);
  expect(view.querySelector('.agent-needs-you')?.textContent).toContain("AP is waiting on a permission prompt");
  expect(view.querySelector('details.agent-needs-you')).toBeNull();
  expect(view.querySelector('.agent-needs-you')?.textContent).not.toContain("yoke:needs-answer");
  expect(view.querySelector(".agent-needs-you .review-badge")?.textContent).toBe("Unreviewed");
});

it("renders lifecycle and ticket/report labels with both Mac names in the log without changing human styling", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const agentChatLogPanel = await logPanel();
  chat.threads.set("p", [
    { type: "sent", id: "person", at: 1, to: "p", label: "AD", text: "Keep me informed" },
    ...(["ticket", "report", "hired", "clocked_out"] as const).map((activity, i) => ({ type: "agent_chat" as const, id: activity, at: i + 2, from: { name: "AD", project: "p", mac: "MacBook Pro" }, to: { name: "AP", project: "remote", mac: "Pool House iMac" }, activity, text: "Short preview\n\nFull text" })),
  ]);
  const view = chatView(p as never);
  expect(view.querySelector('details.agent-chat')).toBeNull();
  const rows = [...agentChatLogPanel(p as never).querySelectorAll('details.agent-chat')];
  expect(rows).toHaveLength(4);
  expect(rows.map((r) => r.querySelector('.agent-activity-label')?.textContent)).toEqual(["Ticket", "Report", undefined, undefined]);
  expect(rows[2].querySelector('.agent-chat-direction')?.textContent).toBe("ADaddedAP");
  expect(rows[3].querySelector('.agent-chat-direction')?.textContent).toBe("ADstoppedAP");
  expect(rows[0].querySelector('.agent-chat-mac')?.getAttribute('title')).toBe("MacBook Pro → Pool House iMac");
  expect(view.querySelector('[data-msg="person"]')?.className).toBe("msg me");
});

it("clears red needs-you state when the viewer answers, leaving the line collapsed in the log", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const agentChatLogPanel = await logPanel();
  const urgent = { type: "agent_chat" as const, id: "resolved", at: 50, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nReview this prompt` };
  chat.threads.set("p", [urgent]);
  expect(chatView(p as never).querySelector('.agent-needs-you')).not.toBeNull();
  chat.threads.set("p", [urgent, { type: "sent", id: "answer", at: 0, to: "p", label: "AP", cook: "AP", text: "Reviewed" }]);
  expect(chatView(p as never).querySelector('[data-msg="resolved"]')).toBeNull();
  const view = agentChatLogPanel(p as never);
  expect(view.querySelector('.agent-needs-you')).toBeNull();
  expect(view.querySelector<HTMLDetailsElement>('details[data-msg="resolved"]')!.open).toBe(false);
});

it.each([true, false])("describes lifecycle history without inventing a requester: observed=%s", async (observed) => {
  const { chat } = await import("../chat");
  const chatView = await logPanel();
  chat.threads.set("p", (["hired", "clocked_out"] as const).map((activity, i) => ({
    type: "agent_chat" as const, id: `observed-${i}`, at: i + 1,
    from: { name: "Yoke", project: "p" }, to: { name: "eng", project: "p" },
    activity, text: "Observed roster change", ...{ observed },
  })));
  document.body.replaceChildren(chatView(p as never));
  expect([...document.querySelectorAll('.agent-chat-direction')].map((n) => n.textContent)).toEqual(["engjoined the roster", "engleft the roster"]);
  expect(document.querySelector('details.agent-chat')?.hasAttribute('open')).toBe(false);
});

/** A long project's log: `n` agent lines, oldest first. */
const longLog = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ type: "agent_chat" as const, id: `L${from + i}`, at: from + i + 1, from: { name: "AD", project: "long" }, to: { name: "AP", project: "remote" }, text: `Line **${from + i}** with a [link](https://example.com)` }));

async function openLog(id: string) {
  const log = await import("./agentChatLogPanel");
  if (!log.agentChatLogOpen(id)) log.toggleAgentChatLog(id);
  return log;
}

it("draws a bounded window of a long agent log, so a redraw costs the same at 3,000 lines as at 200", async () => {
  const { chat } = await import("../chat");
  const log = await openLog("long");
  const long = { ...p, id: "long" };
  chat.threads.set("long", longLog(3000));
  const panel = log.agentChatLogPanel(long as never)!;
  const list = panel.querySelector<HTMLElement>(".agent-chat-log")!;
  const rows = [...list.querySelectorAll<HTMLElement>("details.agent-chat")];
  expect(rows).toHaveLength(log.LOG_PAGE);
  expect(rows.at(-1)!.dataset.msg).toBe("L2999");
  expect(rows[0].dataset.msg).toBe(`L${3000 - log.LOG_PAGE}`);
  // The DOM a redraw re-attaches stays small: about a dozen nodes per drawn row.
  expect(list.getElementsByTagName("*").length).toBeLessThan(log.LOG_PAGE * 15);
  expect(list.querySelector(".agent-log-earlier")?.textContent).toBe(`Show ${log.LOG_PAGE} earlier (${3000 - log.LOG_PAGE} more)`);
});

it("draws earlier lines on request and keeps the window still while scrolled up as new lines arrive", async () => {
  const { chat } = await import("../chat");
  const log = await openLog("long2");
  const long = { ...p, id: "long2" };
  chat.threads.set("long2", longLog(500));
  const ids = () => [...log.agentChatLogPanel(long as never)!.querySelectorAll<HTMLElement>("details.agent-chat")].map((r) => r.dataset.msg);
  expect(ids()).toHaveLength(log.LOG_PAGE);
  const panel = log.agentChatLogPanel(long as never)!;
  const list = panel.querySelector<HTMLElement>(".agent-chat-log")!;
  document.body.replaceChildren(panel);
  list.querySelector<HTMLButtonElement>(".agent-log-earlier")!.click();
  expect(app.render).toHaveBeenCalled();
  let drawn = ids();
  expect(drawn).toHaveLength(2 * log.LOG_PAGE);
  expect(drawn[0]).toBe(`L${500 - 2 * log.LOG_PAGE}`);
  // Scrolled up reading: new lines append below without dropping the oldest drawn line.
  chat.threads.set("long2", [...longLog(500), ...longLog(5, 500)]);
  drawn = ids();
  expect(drawn[0]).toBe(`L${500 - 2 * log.LOG_PAGE}`);
  expect(drawn.at(-1)).toBe("L504");
  // The last press reveals only what is left, then the button goes.
  list.querySelector<HTMLButtonElement>(".agent-log-earlier")!.click();
  drawn = ids();
  expect(drawn).toHaveLength(505);
  expect(log.agentChatLogPanel(long as never)!.querySelector(".agent-log-earlier")).toBeNull();
  // The pressed button is gone, so the keyboard lands on the first row.
  await Promise.resolve();
  expect(document.activeElement).toBe(list.querySelector("details > summary"));
  // Back at the bottom, the window shrinks to one page.
  list.dispatchEvent(new Event("scroll"));
  expect(ids()).toHaveLength(log.LOG_PAGE);
});

it("names the Macs of a real cross-Mac exchange from its projects, and none for a same-Mac one", async () => {
  const { chat } = await import("../chat");
  const agentChatLogPanel = await logPanel();
  const pool = { id: "pool", name: "Pool House", folder: "/p", kitchen: { host: "imac", name: "pool" } };
  app.state.projects = [p, pool];
  try {
    chat.threads.set("p", [
      { type: "agent_chat", id: "out", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "pool" }, text: "Check the relay" },
      { type: "agent_chat", id: "local", at: 3, from: { name: "AD", project: "p" }, to: { name: "cook", project: "p" }, activity: "ticket", text: "Build it" },
    ]);
    const panel = agentChatLogPanel(p as never);
    const macs = [...panel.querySelectorAll("details.agent-chat")].map((r) => r.querySelector(".agent-chat-mac")?.textContent ?? null);
    expect(macs).toEqual(["this Mac → imac", null]);
  } finally {
    app.state.projects = [p];
  }
});

it("opens the agent-to-agent chat log from a summary row, and leaves it open when it already is", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const log = await import("./agentChatLogPanel");
  if (log.agentChatLogOpen("p")) log.toggleAgentChatLog("p");
  chat.threads.set("p", [
    { type: "sent", id: "human", at: 1, to: "p", label: "AD", text: "Coordinate this" },
    { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check it" },
  ]);
  const open = () => [...chatView(p as never).querySelectorAll<HTMLButtonElement>(".agent-chat-summary button")].find((b) => b.textContent === "Open log")!;
  open().click();
  expect(log.agentChatLogOpen("p")).toBe(true);
  open().click();
  expect(log.agentChatLogOpen("p")).toBe(true);
  log.toggleAgentChatLog("p");
});

it("keeps keyboard focus on Open log when the redraw replaces its row", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { keepingFocus } = await import("../dom");
  chat.threads.set("p", [
    { type: "sent", id: "human", at: 1, to: "p", label: "AD", text: "Coordinate this" },
    { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check it" },
  ]);
  const root = document.createElement("div");
  document.body.append(root);
  root.replaceChildren(chatView(p as never));
  const open = () => [...root.querySelectorAll<HTMLButtonElement>(".agent-chat-summary button")].find((b) => b.textContent === "Open log")!;
  const before = open();
  before.focus();
  keepingFocus(() => root.replaceChildren(chatView(p as never)));
  expect(open()).not.toBe(before);
  expect(document.activeElement).toBe(open());
  root.remove();
});

it("sums only the agent lines beside the turns drawn, not those under Show earlier", async () => {
  const { chat } = await import("../chat");
  const { chatView, CHAT_PAGE } = await import("./chatView");
  const old = Array.from({ length: 5 }, (_, i) => ({ type: "agent_chat" as const, id: `old${i}`, at: 1 + i, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Earlier" }));
  const asks = Array.from({ length: CHAT_PAGE + 2 }, (_, i) => ({ type: "sent" as const, id: `q${i}`, at: 100 + i * 10, to: "p", label: "AD", text: `Question ${i}` }));
  const recent = { type: "agent_chat" as const, id: "recent", at: 100 + (CHAT_PAGE + 1) * 10 + 5, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Now" };
  chat.threads.set("p", [...old, ...asks, recent]);
  const rows = [...chatView(p as never).querySelectorAll<HTMLElement>(".agent-chat-summary")].map((r) => r.firstChild?.textContent);
  expect(rows).toEqual(["Agents exchanged 1 message"]);
});
