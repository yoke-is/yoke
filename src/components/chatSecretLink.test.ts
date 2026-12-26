// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from "vitest";
import type { Project } from "../logic";
import type { ChatEvent } from "../thread";

const app = vi.hoisted(() => ({
  call: vi.fn(async () => null),
  render: vi.fn(),
  setView: vi.fn(),
  state: {
    role: "host",
    projects: [] as unknown[],
    selected: "p",
    status: new Map(),
    beads: new Map(),
    rooms: new Map(),
    joined: [{ room: "room", member: "g", access: "viewer", name: "Sam", outbox: [] }],
  },
}));
vi.mock("../app", () => app);

beforeEach(() => {
  app.state.role = "host";
  app.state.joined[0].room = "room";
});

/** What a row offers to keep in the Library: its opened menu's items and its files' buttons. */
function keeps(row: Element): string[] {
  const menu = row.querySelector<HTMLDetailsElement>("details.msg-menu")!;
  menu.open = true;
  menu.dispatchEvent(new Event("toggle"));
  const named = [...row.querySelectorAll("button")].map((b) => b.getAttribute("aria-label") ?? b.textContent ?? "");
  return named.filter((name) => name.includes("Library")).sort();
}

it("shares the selected chat row in toolbar order without including neighboring text or attachment data", async () => {
  const { chat } = await import("../chat");
  const { agentMessage, chatView } = await import("./threadTestHelpers");
  const { registerSecretItemPublisher } = await import("./secretLinkButton");
  const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as Project;
  app.state.projects = [project];
  const events: ChatEvent[] = [
    {
      type: "sent", id: "ask", at: 1, to: project.id, label: "Concierge",
      text: "Selected question\n\nAttached:\n- /private/shot.png\n\n![shot.png](data:image/png;base64,QUFB)",
      context: "Private selection context",
    },
    { type: "reply", id: "ask", at: 2, file: "progress.md", seq: 1, is_final: false, text: "Selected progress" },
    {
      type: "reply", id: "ask", at: 3, file: "answer.md", seq: null, is_final: true,
      text: "Selected answer\n\n![Sketch](data:image/png;base64,QkJC)\n\n<!-- yoke:private-marker -->",
    },
    {
      type: "sent", id: "other", at: 4, to: project.id, label: "Concierge", text: "Invited person's message",
      author: { id: "g", name: "Sam", role: "guest" },
    },
    { type: "posted", id: "post", at: 5, file: "post.md", text: "Selected announcement" },
    { type: "sent", id: "file", at: 6, to: project.id, label: "Concierge", text: "Attached:\n- /private/notes.pdf" },
    { type: "sent", id: "group-first", at: 7, to: project.id, label: "Ash", cook: "ash", group_id: "check", text: "Check the release" },
    { type: "sent", id: "group-second", at: 7, to: project.id, label: "Cedar", cook: "cedar", group_id: "check", text: "Check the release" },
    { type: "reply", id: "group-first", at: 8, file: "ash.md", seq: null, is_final: true, text: "Build passed" },
    { type: "reply", id: "group-second", at: 9, file: "cedar.md", seq: null, is_final: true, text: "Tests passed" },
    { type: "sent", id: "own", at: 10, to: project.id, label: "Concierge", text: '<!-- yoke:imessage {"chat":"c","message":"m"} Private. -->\nBook the clinic' },
    { type: "reply", id: "own", at: 11, file: "own.md", seq: null, is_final: true, text: "Booked" },
    { type: "sent", id: "quoting", at: 12, to: project.id, label: "Concierge", text: "<!-- yoke:imessage quoted Private. -->\nThanks\n\nAttached:\n- /private/clinic.pdf" },
  ];
  chat.threads.set(project.id, events);

  let available = false;
  const open = vi.fn();
  registerSecretItemPublisher({ canShare: (id) => id === project.id && available, open });
  const shareSelector = "button[aria-label='Secret link']";
  expect(chatView(project).querySelector(shareSelector)).toBeNull();

  available = true;
  const view = chatView(project);
  expect(view.querySelectorAll('[data-msg="group-first"]').length).toBe(1);
  expect(view.querySelector('[data-msg="group-second"]')).toBeNull();
  expect(open).not.toHaveBeenCalled();
  for (const [id, title, text] of [
    ["ask", "Message from Owner", "Selected question\n\n[Attachment: shot.png]"],
    ["ask#0", "Message from Concierge", "Selected progress"],
    ["ask#1", "Message from Concierge", "Selected answer\n\n[Image: Sketch]"],
    ["other", "Message from Sam", "Invited person's message"],
    ["post#0", "Message from Concierge", "Selected announcement"],
    ["file", "Message from Owner", "[Attachment: notes.pdf]"],
    ["group-first", "Message from Owner", "Check the release"],
    ["group-first#0", "Message from Ash", "Build passed"],
    ["group-second#0", "Message from Cedar", "Tests passed"],
  ]) {
    const share = view.querySelector<HTMLButtonElement>(`[data-msg="${id}"] ${shareSelector}`)!;
    const reply = share.previousElementSibling!;
    expect(reply.getAttribute("aria-label")).toBe("Reply in thread");
    expect(reply.previousElementSibling!.getAttribute("aria-label")).toBe("Copy message");
    expect(share.nextElementSibling!.className).toBe("msg-menu");
    share.click();
    // An answer's link has an id of its own; the place it has always had finds a link saved by that.
    const [turn, place] = id.split("#");
    const own = place === undefined || turn === "post" ? { id } : { id: expect.stringMatching(new RegExp(`^${turn}#1\\d{12}$`)), was: id };
    // The sender goes along too, for the link's card if the host turns its preview on.
    const author = title.replace(/^Message from /, "");
    expect(open).toHaveBeenLastCalledWith({ project: project.id, kind: "message", ...own, title, author, text }, share);
  }
  expect(open).toHaveBeenCalledTimes(9);

  for (const id of ["own", "own#0", "quoting"]) {
    const row = view.querySelector(`[data-msg="${id}"]`)!;
    expect(row.querySelector("button[aria-label='Copy message']")).not.toBeNull();
    expect(row.querySelector(shareSelector)).toBeNull();
    expect(keeps(row), id).toEqual([]);
  }
  expect(keeps(view.querySelector('[data-msg="file"]')!)).toEqual(["Add to Library", "Keep notes.pdf in the Library"]);
  expect(keeps(view.querySelector('[data-msg="ask#1"]')!)).toEqual(["Add to Library"]);
  for (const [about, offered] of [["own", []], ["ask", ["Add to Library"]]] as const) {
    const note = { type: "agent_chat" as const, id: `note-${about}`, at: 13, from: { name: "Yoke", project: "p" }, to: { name: "you", project: "p" }, reply_to: about, text: "It waits." };
    chat.threads.set(project.id, [...events, note]);
    expect(keeps(agentMessage(project, note, true)), about).toEqual(offered);
  }
  chat.threads.set(project.id, events);

  const keptShare = view.querySelector<HTMLButtonElement>(shareSelector)!;
  app.state.joined[0].room = project.id;
  keptShare.click();
  expect(open).toHaveBeenCalledTimes(9);
  const joinedView = chatView(project);
  expect(joinedView.querySelector('[data-msg="ask#1"] button[aria-label="Copy message"]')).not.toBeNull();
  expect(joinedView.querySelector(shareSelector)).toBeNull();

  app.state.joined[0].room = "room";
  app.state.role = "guest";
  keptShare.click();
  expect(open).toHaveBeenCalledTimes(9);
  expect(chatView(project).querySelector(shareSelector)).toBeNull();
});

it("keeps an answer's link its own when a late note comes and when an answer is deleted", async () => {
  const { chat } = await import("../chat");
  const { chatView } = await import("./threadTestHelpers");
  const { registerSecretItemPublisher } = await import("./secretLinkButton");
  const project = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" } } as Project;
  app.state.projects = [project];
  const reply = (file: string, at: number, text: string, is_final = false): ChatEvent => ({ type: "reply", id: "ask", at, file, seq: null, is_final, text });
  const asked: ChatEvent = { type: "sent", id: "ask", at: 1, to: "p", label: "Concierge", text: "Is it out?" };
  const first = reply("ask.1.md", 2, "Building");
  const answer = reply("ask.md", 4, "It is out", true);
  const late = reply("ask.2.md", 5, "Uploading");
  // What each answer's button opens in the chat as `events` leave it, by the answer's words.
  const open = vi.fn();
  registerSecretItemPublisher({ canShare: () => true, open });
  const links = (events: ChatEvent[]) => {
    chat.threads.set("p", events);
    open.mockClear();
    const drawn = chatView(project);
    for (const b of drawn.querySelectorAll<HTMLButtonElement>('[data-msg^="ask#"] button[aria-label="Secret link"]')) b.click();
    return Object.fromEntries((open.mock.calls as [{ text: string; id: string; was?: string }][]).map(([{ text, id, was }]) => [text, { id, was }]));
  };

  const before = links([asked, first, answer]);
  expect.soft(before).toEqual({ Building: { id: "ask#1002643145661", was: "ask#0" }, "It is out": { id: "ask#1002376798798", was: "ask#1" } });

  // Links made to both answers now, by the words each opens. Which one each button finds afterwards:
  // its own or none, and never one saved by a place, which is no one's for sure any more.
  const made = new Map(Object.entries(before).map(([words, { id }]) => [id, words]));
  const found = (events: ChatEvent[]) =>
    Object.fromEntries(Object.entries(links(events)).map(([words, { id, was }]) => [words, made.get(id) ?? was ?? null]));
  const deleted: ChatEvent = { type: "cancelled", id: "ask/ask.1.md", at: 6, deleted: true };
  expect.soft(found([asked, first, answer, late]), "a late note").toEqual({ Building: "Building", Uploading: null, "It is out": "It is out" });
  expect.soft(found([asked, first, answer, deleted]), "a deletion").toEqual({ "It is out": "It is out" });
  expect.soft(found([asked, first, answer, late, deleted]), "a late note, then a deletion").toEqual({ Uploading: null, "It is out": "It is out" });

  // Where an answer may have moved, no old place goes along, even when its deletion is all that is left.
  for (const events of [[asked, first, answer, late], [asked, first, answer, deleted], [asked, answer, deleted]])
    expect.soft(Object.values(links(events)).map((l) => l.was).filter(Boolean)).toEqual([]);
});
