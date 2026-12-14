// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Person } from "../signin";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } };
const app = { call: vi.fn(async () => null), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), selectedProject: () => p, state: { role: "host", projects: [p], selected: "p", view: "chat", joined: null as { member: string } | null, mode: { kind: "view" }, status: new Map(), beads: new Map(), rooms: new Map() } };
vi.mock("../app", () => app);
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

it("interleaves both agent directions between human messages without adding prompts or action controls", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { saveAgentChats } = await import("../agentChatLogic");
  chat.threads.set("p", [
    { type: "sent", id: "human", at: 1, to: "p", label: "AD", text: "Coordinate this" },
    { type: "agent_chat", id: "a", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check **delivery**" },
    { type: "reply", id: "human", at: 3, file: "answer.md", seq: null, is_final: true, text: "Checking" },
    { type: "agent_chat", id: "b", at: 4, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: "Done" },
    { type: "posted", id: "post", at: 5, file: "update.md", text: "Update for you" },
  ]);
  const visible = () => [...chatView(p as never).querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg);
  expect(visible()).toEqual(["human", "human#0", "post#0"]);
  saveAgentChats("local-host", true);
  expect(visible()).toEqual(["human", "a", "human#0", "b", "post#0"]);
  const view = chatView(p as never);
  expect([...view.querySelectorAll('.agent-chat .chat-agent-pill')].map((p) => p.textContent)).toEqual(["AD", "AP", "AP", "AD"]);
  document.body.replaceChildren(view);
  const firstAgent = view.querySelector<HTMLDetailsElement>('details.agent-chat')!;
  firstAgent.open = true;
  firstAgent.dispatchEvent(new Event("toggle"));
  expect(view.querySelector('.agent-chat strong')?.textContent).toBe("delivery");
  expect(view.querySelector('.agent-chat .cancel')).toBeNull();
  expect(view.querySelector('.agent-chat .working')).toBeNull();
  expect(view.querySelector('.rail')?.getAttribute("aria-label")).toBe("Prompts in this thread");
  saveAgentChats("local-host", false);
  expect(visible()).toEqual(["human", "human#0", "post#0"]);
  expect(chat.threads.get("p")).toHaveLength(5);
});

it("puts an independent, keyboard accessible checkbox inside Chat and preserves it across views and reloads per account", async () => {
  const { toolbar } = await import("./toolbar");
  const checkbox = () => toolbar().querySelector<HTMLInputElement>('.chat-tab input[type="checkbox"]')!;
  const first = toolbar();
  const check = first.querySelector<HTMLInputElement>('.chat-tab input')!;
  expect(check).not.toBeNull();
  expect(check.closest('button')).toBeNull();
  expect(check.labels?.[0].textContent).toBe("Show agent chats");
  expect(first.querySelector('[aria-label="Chat"]')?.firstElementChild?.tagName.toLowerCase()).toBe("svg");
  document.body.append(first);
  expect(check.checked).toBe(false);
  check.click();
  expect(app.render).toHaveBeenCalled();
  expect(app.setView).not.toHaveBeenCalled();
  expect(checkbox().checked).toBe(true);
  app.state.view = "board";
  expect(checkbox().checked).toBe(true);
  session.person = { user_id: "pat", name: "Same name", email: "", org: null, org_name: null };
  expect(checkbox().checked).toBe(false);
  const pat = toolbar();
  document.body.append(pat);
  pat.querySelector<HTMLInputElement>(".chat-tab input")!.click();
  session.person = { ...session.person, user_id: "sam" };
  expect(checkbox().checked).toBe(false);
  session.person = { ...session.person, user_id: "pat" };
  vi.resetModules();
  expect((await import('./toolbar')).toolbar().querySelector<HTMLInputElement>('.chat-tab input')!.checked).toBe(true);
});

it("separates unsigned guests from the local host", async () => {
  const { chatPreferencePerson } = await import("../agentChatPreference");
  expect(chatPreferencePerson()).toBe("local-host");
  app.state.role = "guest";
  app.state.joined = { member: "guest-1" };
  expect(chatPreferencePerson()).toBe("guest:guest-1");
});

it("keeps overlapping human turns grouped when agent conversations are hidden or shown", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { saveAgentChats } = await import("../agentChatLogic");
  chat.threads.set("p", [
    { type: "sent", id: "first", at: 1, to: "p", label: "AD", text: "First question" },
    { type: "sent", id: "second", at: 3, to: "p", label: "AD", text: "Second question" },
    { type: "reply", id: "first", at: 5, file: "first.md", seq: null, is_final: true, text: "First answer" },
    { type: "reply", id: "second", at: 6, file: "second.md", seq: null, is_final: true, text: "Second answer" },
    { type: "agent_chat", id: "agent", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "remote" }, text: "Check it" },
  ]);
  const order = () => [...chatView(p as never).querySelectorAll<HTMLElement>("[data-msg]")].map((n) => n.dataset.msg);
  expect(order()).toEqual(["first", "first#0", "second", "second#0"]);
  saveAgentChats("local-host", true);
  expect(order()).toEqual(["first", "agent", "first#0", "second", "second#0"]);
});

it("keeps keyboard focus on the checkbox when the change redraws the toolbar", async () => {
  const { toolbar } = await import("./toolbar");
  document.body.replaceChildren(toolbar());
  const check = document.querySelector<HTMLInputElement>('.chat-tab input')!;
  check.focus();
  app.render.mockImplementationOnce(() => document.body.replaceChildren(toolbar()));
  check.click();
  const replacement = document.querySelector<HTMLInputElement>('.chat-tab input')!;
  expect(replacement).toBe(check);
  expect(replacement.checked).toBe(true);
  expect(document.activeElement).toBe(replacement);
  const { keepingFocus } = await import("../dom");
  keepingFocus(() => document.body.replaceChildren(toolbar()));
  expect(document.activeElement).toBe(document.querySelector('.chat-tab input'));
});

it("collapses routine activity to a native one-line summary and retains expansion through redraw", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { saveAgentChats } = await import("../agentChatLogic");
  saveAgentChats("local-host", true);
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
  saveAgentChats("different-person", true);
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

it("renders lifecycle and ticket/report labels with both Mac names without changing human styling", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { saveAgentChats } = await import("../agentChatLogic");
  saveAgentChats("local-host", true);
  chat.threads.set("p", [
    { type: "sent", id: "person", at: 1, to: "p", label: "AD", text: "Keep me informed" },
    ...(["ticket", "report", "hired", "clocked_out"] as const).map((activity, i) => ({ type: "agent_chat" as const, id: activity, at: i + 2, from: { name: "AD", project: "p", mac: "MacBook Pro" }, to: { name: "AP", project: "remote", mac: "Pool House iMac" }, activity, text: "Short preview\n\nFull text" })),
  ]);
  const view = chatView(p as never);
  const rows = [...view.querySelectorAll('details.agent-chat')];
  expect(rows).toHaveLength(4);
  expect(rows.map((r) => r.querySelector('.agent-activity-label')?.textContent)).toEqual(["Ticket", "Report", undefined, undefined]);
  expect(rows[2].querySelector('.agent-chat-direction')?.textContent).toBe("ADaddedAP");
  expect(rows[3].querySelector('.agent-chat-direction')?.textContent).toBe("ADstoppedAP");
  expect(rows[0].querySelector('.agent-chat-mac')?.getAttribute('title')).toBe("MacBook Pro → Pool House iMac");
  expect(view.querySelector('[data-msg="person"]')?.className).toBe("msg me");
});

it("clears red needs-you state when the viewer answers, and then respects the routine filter", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { NEEDS_ANSWER_MARKER } = await import("../thread");
  const { saveAgentChats } = await import("../agentChatLogic");
  const urgent = { type: "agent_chat" as const, id: "resolved", at: 50, from: { name: "AP", project: "remote" }, to: { name: "AD", project: "p" }, text: `${NEEDS_ANSWER_MARKER}\nReview this prompt` };
  chat.threads.set("p", [urgent]);
  expect(chatView(p as never).querySelector('.agent-needs-you')).not.toBeNull();
  chat.threads.set("p", [urgent, { type: "sent", id: "answer", at: 0, to: "p", label: "AD", text: "Reviewed" }]);
  expect(chatView(p as never).querySelector('[data-msg="resolved"]')).toBeNull();
  saveAgentChats("local-host", true);
  const view = chatView(p as never);
  expect(view.querySelector('.agent-needs-you')).toBeNull();
  expect(view.querySelector<HTMLDetailsElement>('details[data-msg="resolved"]')!.open).toBe(false);
});

it("describes roster observations without attributing an unrecorded lifecycle action", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { saveAgentChats } = await import("../agentChatLogic");
  saveAgentChats("local-host", true);
  chat.threads.set("p", (["hired", "clocked_out"] as const).map((activity, i) => ({
    type: "agent_chat" as const, id: `observed-${i}`, at: i + 1,
    from: { name: "Yoke", project: "p" }, to: { name: "eng", project: "p" },
    activity, text: "Observed roster change", ...{ observed: true },
  })));
  document.body.replaceChildren(chatView(p as never));
  expect([...document.querySelectorAll('.agent-chat-direction')].map((n) => n.textContent)).toEqual(["engjoined the roster", "engleft the roster"]);
  expect(document.querySelector('details.agent-chat')?.hasAttribute('open')).toBe(false);
});

it("names the Macs of a real cross-Mac exchange from its projects, and none for a same-Mac one", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./chatView");
  const { saveAgentChats } = await import("../agentChatLogic");
  saveAgentChats("local-host", true);
  const pool = { id: "pool", name: "Pool House", folder: "/p", kitchen: { host: "imac", name: "pool" } };
  app.state.projects = [p, pool];
  try {
    chat.threads.set("p", [
      { type: "agent_chat", id: "out", at: 2, from: { name: "AD", project: "p" }, to: { name: "AP", project: "pool" }, text: "Check the relay" },
      { type: "agent_chat", id: "local", at: 3, from: { name: "AD", project: "p" }, to: { name: "cook", project: "p" }, activity: "ticket", text: "Build it" },
    ]);
    const view = chatView(p as never);
    const macs = [...view.querySelectorAll("details.agent-chat")].map((r) => r.querySelector(".agent-chat-mac")?.textContent ?? null);
    expect(macs).toEqual(["this Mac → imac", null]);
  } finally {
    app.state.projects = [p];
  }
});
