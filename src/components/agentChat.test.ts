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
