// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Person } from "../signin";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), selectedProject: () => p, state: { role: "host", projects: [p], selected: "p", view: "chat", joined: null as { member: string } | null, mode: { kind: "view" }, status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
const session = { person: null as Person | null };
vi.mock("../signin", () => ({ signedInPerson: () => session.person }));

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
  const { agentChatLogPanel } = await import("./agentChatLogPanel");
  chat.threads.set("p", [
    { type: "sent", id: "human", at: 1, to: "p", label: "AD", text: "Coordinate this" },
    { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check **delivery**" },
    { type: "reply", id: "human", at: 3, file: "answer.md", seq: null, is_final: true, text: "Checking" },
    { type: "agent_chat", id: "b", at: 4, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: "Done" },
    { type: "posted", id: "post", at: 5, file: "update.md", text: "Update for you" },
  ]);
  const ids = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg);
  expect(ids(chatView(p as never))).toEqual(["human", "human#0", "post#0"]);
  const panel = agentChatLogPanel(p as never);
  expect(panel.querySelector("h2")?.textContent).toBe("Agent-to-agent chat log");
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
  const { sidePanelFor } = await import("./sidePanel");
  const { installShortcuts } = await import("../shortcuts");
  const bar = toolbar();
  expect(bar.querySelector('input[type="checkbox"]')).toBeNull();
  expect(bar.textContent).not.toContain("Show agent chats");
  const monitor = () => toolbar().querySelector<HTMLButtonElement>('button[aria-label="Agent-to-agent chat log"]')!;
  expect(monitor().getAttribute("aria-pressed")).toBe("false");
  // The right of the bar, past the spacer, just before the host's Invite and Add agent.
  expect(bar.querySelector('.spacer ~ [aria-label="Agent-to-agent chat log"] + .bar-acts')).not.toBeNull();
  monitor().click();
  expect(app.render).toHaveBeenCalled();
  expect(monitor().getAttribute("aria-pressed")).toBe("true");
  const open = sidePanelFor(p as never)!;
  expect(open.getAttribute("aria-label")).toBe("Agent-to-agent chat log");
  open.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
  expect(sidePanelFor(p as never)).toBeNull();
  monitor().click();
  expect(sidePanelFor(p as never)).not.toBeNull();
  const stop = installShortcuts();
  // Every chat message carries a closed More menu; it must not swallow Escape.
  const { msgMenu } = await import("./msgMenu");
  const closedMenu = msgMenu(() => "text");
  document.body.append(closedMenu);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  expect(sidePanelFor(p as never)).toBeNull();
  // Focus usually sits in the chat composer: an Escape it doesn't use closes the panel too, but
  // other fields keep theirs.
  const composer = document.createElement("div");
  composer.className = "composer-wrap";
  const field = composer.appendChild(document.createElement("textarea"));
  const other = document.createElement("input");
  document.body.append(composer, other);
  monitor().click();
  other.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  expect(sidePanelFor(p as never)).not.toBeNull();
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
  stop();
  expect(sidePanelFor(p as never)).toBeNull();
  expect(monitor().getAttribute("aria-pressed")).toBe("false");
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
  expect(order()).toEqual(["first", "first#0", "second", "second#0"]);
});

it("collapses routine activity to a native one-line summary and retains expansion through redraw", async () => {
  const { chat } = await import("../chat");
  const { agentChatLogPanel: chatView } = await import("./agentChatLogPanel");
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
  chat.threads.set("p", [{ type: "agent_chat", id: "urgent", at: 1, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nAP is waiting on a permission prompt on Pool House iMac` }]);
  const view = chatView(p as never);
  expect(view.querySelector('.agent-needs-you')?.textContent).toContain("AP is waiting on a permission prompt");
  expect(view.querySelector('details.agent-needs-you')).toBeNull();
  expect(view.querySelector('.agent-needs-you')?.textContent).not.toContain("yoke:needs-answer");
});

it("renders lifecycle and ticket/report labels with both Mac names in the log without changing human styling", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { agentChatLogPanel } = await import("./agentChatLogPanel");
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
  const { agentChatLogPanel } = await import("./agentChatLogPanel");
  const urgent = { type: "agent_chat" as const, id: "resolved", at: 50, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nReview this prompt` };
  chat.threads.set("p", [urgent]);
  expect(chatView(p as never).querySelector('.agent-needs-you')).not.toBeNull();
  chat.threads.set("p", [urgent, { type: "sent", id: "answer", at: 0, to: "p", label: "AD", text: "Reviewed" }]);
  expect(chatView(p as never).querySelector('[data-msg="resolved"]')).toBeNull();
  const view = agentChatLogPanel(p as never);
  expect(view.querySelector('.agent-needs-you')).toBeNull();
  expect(view.querySelector<HTMLDetailsElement>('details[data-msg="resolved"]')!.open).toBe(false);
});

it("describes roster observations without attributing an unrecorded lifecycle action", async () => {
  const { chat } = await import("../chat");
  const { agentChatLogPanel: chatView } = await import("./agentChatLogPanel");
  chat.threads.set("p", (["hired", "clocked_out"] as const).map((activity, i) => ({
    type: "agent_chat" as const, id: `observed-${i}`, at: i + 1,
    from: { name: "Yoke", project: "p" }, to: { name: "eng", project: "p" },
    activity, text: "Observed roster change", ...{ observed: true },
  })));
  document.body.replaceChildren(chatView(p as never));
  expect([...document.querySelectorAll('.agent-chat-direction')].map((n) => n.textContent)).toEqual(["engjoined the roster", "engleft the roster"]);
  expect(document.querySelector('details.agent-chat')?.hasAttribute('open')).toBe(false);
});
