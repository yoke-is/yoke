// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const launch = { id: "c-launch", name: "launch", at: 2 };
const views = { channels: [{ id: "general", name: "General", at: 0 }, launch, { id: "c-ops", name: "ops", at: 3 }], placed: {} };
const message = { id: "d1", from: "m1", to: "me", text: "hi", at: 5, delivered: true, when: 5 };
const app = vi.hoisted(() => ({
  call: vi.fn(), render: vi.fn(), refreshProject: vi.fn(), setView: vi.fn(), select: vi.fn(), showNotice: vi.fn(),
  state: { role: "host", joined: [], projects: [] as unknown[], selected: "p", view: "chat", mode: { kind: "view" }, status: new Map(), beads: new Map(), rooms: new Map() },
}));
vi.mock("./app", () => app);
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined) }));
vi.mock("./components/liveView", () => ({ openLive: vi.fn(), liveCook: () => null, liveView: () => null }));

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" } as never;
const mark = { id: "m1", name: "Mark", role: "guest" } as const;
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

let channels: typeof import("./components/channelsPanel");
let agent: typeof import("./components/agentPanel");
let person: typeof import("./components/personPanel");
let log: typeof import("./components/agentChatLogPanel");
let dm: typeof import("./dm");
let dmp: typeof import("./components/dmPanel");
let ticket: typeof import("./components/ticketPanel");
let task: typeof import("./components/chatTaskPanel");
let room: typeof import("./components/ticketRoom");
let tickets: typeof import("./supportTicket");
let support: typeof import("./supportDm");
let supportPanel: typeof import("./components/supportDmPanel");

beforeAll(async () => {
  // One at a time: these import each other, and loading them together never finishes.
  await import("./components/chatView");
  channels = await import("./components/channelsPanel");
  agent = await import("./components/agentPanel");
  person = await import("./components/personPanel");
  log = await import("./components/agentChatLogPanel");
  dm = await import("./dm");
  dmp = await import("./components/dmPanel");
  ticket = await import("./components/ticketPanel");
  task = await import("./components/chatTaskPanel");
  room = await import("./components/ticketRoom");
  tickets = await import("./supportTicket");
  support = await import("./supportDm");
  supportPanel = await import("./components/supportDmPanel");
}, 30_000);
beforeEach(async () => {
  app.call.mockReset();
  app.call.mockImplementation(async (cmd: string) =>
    cmd === "channels_list" ? views
      : cmd === "dm_conversation" ? { me: "me", messages: [message] }
        : cmd === "dm_conversations" ? { me: "me", conversations: [{ with: "m1", last: message, unread: 1 }] }
          : cmd === "library_list" ? []
            : null);
  app.state.projects = [p];
  app.state.status.set("p", { kitchen_id: "k", agents: [{ name: "Atlas", role: "cook", backend: "claude", state: "busy" }] });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  channels.channelsOf("p");
  await flush();
  channels.choose("p", launch.id);
});
afterEach(() => {
  // Every panel closed, so the next test starts with an empty column.
  channels.dropChannelSettings();
  log.hideAgentChatLog();
  person.closePersonPanel();
  agent.closeAgentPanel();
  dm.closeDm();
  tickets.resetTicket();
  task.clearChatTask();
  support.closeSupport();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

/** What main.ts's draw does: settle the agent panel, then the first panel open has the column. */
const draw = (inChat = true): string | null => {
  agent.keepAgentPanelFor("p");
  channels.keepChannelSettingsFor("p");
  const panel = log.agentChatLogPanel(p) ?? person.personPanel(p) ?? agent.agentPanel(p) ?? supportPanel.supportDmPanel() ?? dmp.dmPanel(p) ?? (inChat ? channels.channelSettingsPanel(p) : null) ?? ticket.ticketPanel(p);
  const list = channels.channelsPanel(p, [], new Set());
  channels.markOnlyShown(list, panel?.dataset.panel);
  document.body.replaceChildren(list, ...(panel ? [panel] : []));
  return panel?.dataset.panel ?? null;
};
const settings = () => channels.openChannelSettings("p", launch.id);
const close = () => document.querySelector<HTMLButtonElement>(".side-panel-close")!.click();

const others = {
  agent: () => agent.openAgentPanel(p, "Atlas"),
  person: () => person.togglePersonPanel(p, mark),
  dm: () => dm.openDm("p", "m1"),
  "agent-chat-log": () => log.openAgentChatLog("p"),
};

it("closes a channel's settings when another project is chosen, though a panel in front of them shows there", () => {
  support.openSupportConversation(1);
  settings();
  expect(draw()).toBe("channel-settings");
  // What draw() does there: the conversation, which belongs to no project, is asked first.
  channels.keepChannelSettingsFor("q");
  expect(supportPanel.supportDmPanel()).not.toBeNull();
  expect(draw()).toBe("support-dm");
});

describe.each(Object.entries(others))("a channel's settings and the %s panel", (name, open) => {
  it("shows the settings over it from the gear, and it again once they close", () => {
    open();
    expect(draw()).toBe(name);
    settings();
    expect(draw()).toBe("channel-settings");
    close();
    expect(draw()).toBe(name);
    close();
    expect(draw()).toBeNull();
  });

  it("comes in front of the settings when it is opened after them, and they are back once it closes", () => {
    settings();
    expect(draw()).toBe("channel-settings");
    open();
    expect(draw()).toBe(name);
    close();
    expect(draw()).toBe("channel-settings");
  });

  it("comes forward when it is asked for again from under the settings, rather than closing unseen", () => {
    open();
    settings();
    expect(draw()).toBe("channel-settings");
    open();
    expect(draw()).toBe(name);
    settings();
    expect(draw()).toBe("channel-settings");
  });

  it("is back when the settings go because another channel was chosen", () => {
    open();
    settings();
    expect(draw()).toBe("channel-settings");
    channels.choose("p", "c-ops");
    expect(draw()).toBe(name);
    // Nothing is left in front: coming back to the channel doesn't cover it again.
    channels.choose("p", launch.id);
    expect(draw()).toBe(name);
  });

  it("is back when the chat leaves the screen, which closes the settings", () => {
    open();
    settings();
    draw();
    channels.dropChannelSettings();
    expect(draw(false)).toBe(name);
    expect(draw()).toBe(name);
  });

  it("is back once the settings are saved", async () => {
    open();
    settings();
    draw();
    document.querySelector<HTMLButtonElement>(".channel-settings-save")!.click();
    await flush();
    expect(draw()).toBe(name);
  });
});

it.each(Object.entries(others))("shows a support ticket asked for over the settings, with the %s panel under them", (_, open) => {
  open();
  settings();
  expect(draw()).toBe("channel-settings");
  room.roomForTicket("p");
  tickets.startTicket(p, "I need support for...");
  expect(draw()).toBe("ticket");
});

it("shows a support ticket asked for over a conversation with the Yoke team, and the other way round", () => {
  support.openSupportConversation(1);
  expect(draw()).toBe("support-dm");
  document.querySelector("textarea")!.value = "half a thought";
  room.roomForTicket("p");
  tickets.startTicket(p, "I need support for...");
  expect(draw()).toBe("ticket");
  supportPanel.clearForSupport();
  support.openSupportConversation(1);
  expect(draw()).toBe("support-dm");
  expect(document.querySelector("textarea")!.value, "what was typed and not sent").toBe("half a thought");
  support.closeSupport();
  expect(draw()).toBe("ticket");
});

it("keeps what was chosen in the settings when the gear brings them forward again", () => {
  // The Channels list offers the people a private channel can be for.
  channels.channelsPanel(p, [], new Set(), [], [{ id: "m1", label: "Mark" }]);
  settings();
  draw();
  // Private, with no one chosen yet: not saved, so only the panel holds it.
  document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
  others.agent();
  expect(draw()).toBe("agent");
  settings();
  expect(draw()).toBe("channel-settings");
  expect(document.querySelector(".channel-access-private")!.getAttribute("aria-pressed")).toBe("true");
});

it("says nothing under the settings is open or read: not the person, the conversation or the agents' log", async () => {
  dm.openDm("p", "m1");
  settings();
  await flush();
  draw();
  await flush();
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "dm_read")).toEqual([]);
  await dm.refreshDms();
  const list = () => channels.channelsPanel(p, [], new Set()).querySelector(".dm-row")!.getAttribute("aria-current");
  expect(list()).toBeNull();
  close();
  expect(draw()).toBe("dm");
  await flush();
  expect(app.call.mock.calls.filter(([cmd]) => cmd === "dm_read")).toHaveLength(1);
  expect(list()).toBe("true");
  dm.closeDm();

  person.togglePersonPanel(p, mark);
  expect(person.personPanelOpen("p", mark)).toBe(true);
  settings();
  expect(person.personPanelOpen("p", mark)).toBe(false);
  person.closePersonPanel();
  channels.closeChannelSettings();

  // The Inbox counts the agents' lines as seen while their log is open.
  log.openAgentChatLog("p");
  settings();
  expect(log.agentChatLogOpen("p")).toBe(false);
  channels.closeChannelSettings();
  expect(log.agentChatLogOpen("p")).toBe(true);
});

const expanded = () => document.querySelector(".channel-settings")!.getAttribute("aria-expanded");
const conversation = () => {
  const row = document.querySelector(".dm-row")!;
  return [row.getAttribute("aria-current"), row.classList.contains("current")];
};

it.each(Object.entries(others))("marks the gear open only while the settings show, not under the %s panel", (name, open) => {
  draw();
  expect(expanded()).toBe("false");
  settings();
  draw();
  expect(expanded()).toBe("true");
  open();
  expect(draw()).toBe(name);
  expect(expanded()).toBe("false");
  close();
  expect(draw()).toBe("channel-settings");
  expect(expanded()).toBe("true");
});

it("doesn't mark the gear open under a conversation with the Yoke team", () => {
  settings();
  supportPanel.clearForSupport();
  support.openSupportConversation(1);
  expect(draw()).toBe("support-dm");
  expect(expanded()).toBe("false");
  support.closeSupport();
  expect(draw()).toBe("channel-settings");
  expect(expanded()).toBe("true");
});

it.each(["person", "agent-chat-log"] as const)("marks a conversation's row only while it shows, not under the %s panel", async (over) => {
  await dm.refreshDms();
  others.dm();
  expect(draw()).toBe("dm");
  expect(conversation()).toEqual(["true", true]);
  others[over]();
  expect(draw()).toBe(over);
  expect(conversation()).toEqual([null, false]);
  close();
  expect(draw()).toBe("dm");
  expect(conversation()).toEqual(["true", true]);
});

it("marks the list of threads, and not the conversation another panel covers beside it", async () => {
  await dm.refreshDms();
  others.dm();
  const { listThreads, closeThreadList } = await import("./threadOpen");
  listThreads("p");
  try {
    others.person();
    expect(draw()).toBe("person");
    expect(conversation()).toEqual([null, false]);
    const row = document.querySelector(".threads-row")!;
    expect([row.getAttribute("aria-current"), row.classList.contains("current")]).toEqual(["true", true]);
  } finally {
    closeThreadList();
  }
});

it("brings a conversation back at its newest message once the settings over it close", async () => {
  others.dm();
  await flush();
  draw();
  await flush();
  const body = () => document.querySelector<HTMLElement>(".dm-panel .side-panel-body")!;
  Object.defineProperty(body(), "scrollHeight", { value: 900 });
  // Someone reading back stays where they are across a redraw.
  body().scrollTop = 200;
  draw();
  await flush();
  expect(body().scrollTop).toBe(200);
  settings();
  draw();
  close();
  expect(draw()).toBe("dm");
  body().scrollTop = 0;
  await flush();
  expect(body().scrollTop).toBe(900);
});

it("brings a support ticket back at its newest message once the settings over it close", async () => {
  room.roomForTicket("p");
  tickets.startTicket(p, "I need support for...");
  expect(draw()).toBe("ticket");
  await flush();
  const body = () => document.querySelector<HTMLElement>(".ticket-panel .side-panel-body")!;
  Object.defineProperty(body(), "scrollHeight", { value: 900 });
  // Someone reading back stays where they are across a redraw.
  body().scrollTop = 200;
  draw();
  await flush();
  expect(body().scrollTop).toBe(200);
  settings();
  expect(draw()).toBe("channel-settings");
  close();
  expect(draw()).toBe("ticket");
  body().scrollTop = 0;
  await flush();
  expect(body().scrollTop).toBe(900);
});

it("brings a conversation with the Yoke team back at its newest message once the settings over it close", async () => {
  support.openSupportConversation(1);
  expect(draw()).toBe("support-dm");
  await flush();
  const body = () => document.querySelector<HTMLElement>('[data-panel="support-dm"] .side-panel-body')!;
  Object.defineProperty(body(), "scrollHeight", { value: 900 });
  // Someone reading back stays where they are across a redraw.
  body().scrollTop = 200;
  draw();
  await flush();
  expect(body().scrollTop).toBe(200);
  settings();
  expect(draw()).toBe("channel-settings");
  close();
  expect(draw()).toBe("support-dm");
  body().scrollTop = 0;
  await flush();
  expect(body().scrollTop).toBe(900);
});

it("gives a task opened after the settings the column, and keeps their choices for when it closes", () => {
  channels.channelsPanel(p, [], new Set(), [], [{ id: "m1", label: "Mark" }]);
  const isPrivate = () => document.querySelector(".channel-access-private")!.getAttribute("aria-pressed");
  settings();
  draw();
  document.querySelector<HTMLButtonElement>(".channel-access-private")!.click();
  others["agent-chat-log"]();
  expect(draw()).toBe("agent-chat-log");
  task.openChatTask("p", "yoke-1", null);
  // No side panel, so main.ts draws the task.
  expect(draw()).toBeNull();
  expect(expanded()).toBe("false");
  // The gear brings them forward over the task, with what was chosen there.
  settings();
  expect(draw()).toBe("channel-settings");
  expect(isPrivate()).toBe("true");
  task.openChatTask("p", "yoke-2", null);
  expect(draw()).toBeNull();
  settings();
  expect(draw()).toBe("channel-settings");
  expect(isPrivate()).toBe("true");
  task.openChatTask("p", "yoke-3", null);
  expect(draw()).toBeNull();
  task.clearChatTask();
  expect(draw()).toBe("channel-settings");
  expect(isPrivate()).toBe("true");
});

it("shows the conversation under the settings when something else brings another channel up", () => {
  others.dm();
  settings();
  expect(draw()).toBe("channel-settings");
  channels.showChannel("p", "c-ops");
  // Before the draw, which reads the settings only after the conversation.
  expect(draw()).toBe("dm");
});

// Three panels: the one opened over the settings shows, not the one the settings covered.
it.each([
  ["agent-chat-log", "person"], ["agent-chat-log", "dm"], ["agent-chat-log", "agent"],
  ["person", "dm"], ["person", "agent"], ["person", "agent-chat-log"],
  ["dm", "person"], ["dm", "agent"], ["dm", "agent-chat-log"],
  ["agent", "person"], ["agent", "dm"], ["agent", "agent-chat-log"],
] as [keyof typeof others, keyof typeof others][])("with %s under the settings, opening %s shows it", (under, opened) => {
  others[under]();
  settings();
  expect(draw()).toBe("channel-settings");
  others[opened]();
  expect(draw()).toBe(opened);
});

it("shows a person asked for again from under the agents' log, rather than closing them unseen", () => {
  others.person();
  others["agent-chat-log"]();
  expect(draw()).toBe("agent-chat-log");
  expect(person.personPanelOpen("p", mark)).toBe(false);
  others.person();
  expect(draw()).toBe("person");
});
