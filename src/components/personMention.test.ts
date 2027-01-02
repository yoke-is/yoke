// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TextBox } from "../voice/textBox";

const p = { id: "p", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const members = [
  { id: "m1", name: "Mark Smith", admitted: true, role: "owner" },
  { id: "m2", name: "Mary", admitted: true, role: "viewer" },
  { id: "m3", name: "Wren Ito", admitted: false, role: "collaborator" },
];
const call = vi.fn(async (cmd: string, a?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "chat_send") return { type: "sent", id: "m1", at: Date.now(), text: a!.text, to: "p", label: "AD" };
  if (cmd === "room_view") return { online: true, members, held: [] };
  if (cmd === "host_name") return "Ana Lee";
  if (cmd === "room_accountable") return { host: "Ana Lee", people: ["Ana Lee", "Mark Smith", "Sam"] };
  return null;
});
const app = {
  call,
  render: vi.fn(),
  refreshProject: vi.fn(),
  setView: vi.fn(),
  setMode: vi.fn(),
  initBeads: vi.fn(),
  showNotice: vi.fn(),
  statusWriter: vi.fn(),
  selectedProject: () => p,
  state: {
    role: "host",
    relayUp: true,
    joined: [] as unknown[],
    projects: [p],
    selected: "p" as string | null,
    status: new Map<string, unknown>(),
    beads: new Map(),
    mode: { kind: "view" },
  },
};
vi.mock("../app", () => app);
const openLive = vi.hoisted(() => vi.fn());
vi.mock("./liveView", async (actual) => ({ ...(await actual<typeof import("./liveView")>()), openLive }));
const openAgentPanel = vi.hoisted(() => vi.fn());
vi.mock("./agentPanel", async (actual) => ({ ...(await actual<typeof import("./agentPanel")>()), openAgentPanel }));
const signedIn = vi.hoisted(() => ({ person: null as { user_id: string; name: string } | null }));
vi.mock("../signin", async (actual) => ({ ...(await actual<typeof import("../signin")>()), signedInPerson: () => signedIn.person }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), clear: () => store.clear() });

const settle = () => new Promise((r) => setTimeout(r, 0));

async function composerOn() {
  const { composer } = await import("./composer");
  const draw = () => document.body.replaceChildren(composer(p as never));
  app.render.mockImplementation(draw);
  draw();
  const text = document.querySelector<TextBox>(".vc-text")!;
  const type = async (value: string) => {
    // The first look asks who is in the project; the answer draws again.
    for (let i = 0; i < 2; i++) {
      text.value = value;
      text.selectionStart = text.selectionEnd = value.length;
      text.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
    }
  };
  const rows = () => [...document.querySelectorAll(".mentions li")].map((li) => li.textContent);
  return { text, type, rows };
}

describe("@-mentioning the project's people", () => {
  beforeEach(() => {
    vi.resetModules();
    call.mockClear();
    store.clear();
    document.body.replaceChildren();
    app.state.role = "host";
    app.state.joined = [];
    signedIn.person = null;
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "marble", role: "eng" }] });
  });

  it("offers the host the people admitted to the room, by first name, then themself, never someone waiting", async () => {
    const { text, type, rows } = await composerOn();
    await type("thanks @ma");
    expect(rows()).toEqual(["Mark Smith", "Mary", "@marble Agent here"]);
    await type("thanks @");
    expect([...document.querySelectorAll(".mentions li[data-kind=people]")].map((li) => li.textContent).filter((r) => !r!.startsWith("@all"))).toEqual(["Mark Smith", "Mary", "Ana Lee You"]);
    await type("@wr");
    expect(rows()).toEqual([]);
    // A reminder to themself: their own name is offered too, after everyone else's.
    await type("@an");
    expect(rows()).toEqual(["Ana Lee You"]);
    await type("thanks @Mark-");
    expect(rows()).toEqual(["Mark Smith"]);
    await type("thanks @mar");
    text.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(text.value).toBe("thanks @Mark ");
    expect([...document.querySelectorAll(".vc-ghost-draft .vc-mark")].map((m) => m.textContent)).toEqual(["@Mark"]);
  });

  it("keeps a person's whole name whole when a format is pressed on part of it", async () => {
    members.push({ id: "m4", name: "Dragon Lee", admitted: true, role: "collaborator" });
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "dragon", role: "eng" }] });
    try {
      const { text, type } = await composerOn();
      const press = async (words: string, part: string) => {
        await type(words);
        const at = words.lastIndexOf(part);
        text.setSelectionRange(at, at + part.length);
        document.querySelector<HTMLButtonElement>('.vc-format [aria-label="Bold"]')!.click();
        return text.value;
      };
      // Alone, "@Dragon" is the agent: here the draft is to it either way, and to Dragon Lee only whole.
      expect(await press("@dragon and @Dragon Lee, please look", "Lee")).toBe("@dragon and @Dragon Lee, please look");
      expect(await press("@dragon and @Dragon Lee, please look", "look")).toBe("@dragon and @Dragon Lee, please **look**");
    } finally {
      members.splice(3);
    }
  });

  it("leaves a person's name ahead of a code block, which would hide it", async () => {
    const { text, type } = await composerOn();
    for (const [words, now] of [
      ["@Mark run npm ci", "@Mark\n```\nrun npm ci\n```"],
      ["npm i @types/node", "```\nnpm i @types/node\n```"],
    ]) {
      await type(words);
      document.querySelector<HTMLButtonElement>('.vc-format [aria-label="Code block"]')!.click();
      expect(text.value).toBe(now);
    }
  });

  it("sends a message that mentions a person to the Concierge, as written", async () => {
    const { chat, sendMessage } = await import("../chat");
    chat.threads.set("p", []);
    expect(await sendMessage(p as never, "@Mark can you check the launch copy?")).toBe(true);
    expect(call).toHaveBeenLastCalledWith("chat_send", { id: "p", to: "p", text: "@Mark can you check the launch copy?" });
  });

  it("draws the mentions in an agent's reply as pills too: a person's name written out, and an agent's", async () => {
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [
      { type: "sent", id: "s1", at: 1, text: "who can check the copy?", to: "p", label: "AD" },
      { type: "reply", id: "s1", at: 2, file: "s1.md", seq: null, is_final: true, text: "@Ana, I asked @Mark Smith and @marble. `@Mary` is in code. **@Mary** can help." },
    ] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const reply = document.querySelector(".reply-body")!;
    const pills = [...reply.querySelectorAll(":is(.mention, .agent-pill)")];
    expect(pills.map((m) => [m.textContent, m.classList.contains("person-mention"), m.classList.contains("agent-pill")])).toEqual([
      ["AL@Ana", true, false],
      ["MS@Mark Smith", true, false],
      ["@marble", false, true],
      ["M@Mary", true, false],
    ]);
    expect(reply.textContent).toContain("@Mark Smith and");
    expect(reply.querySelector("code")!.textContent).toBe("@Mary");
    // Each one opens: the person's side panel beside the chat, the agent's panel.
    const { personPanelOpen } = await import("./personPanel");
    app.setMode.mockClear();
    (pills[1] as HTMLElement).click();
    expect(personPanelOpen("p", { id: "m1", name: "Mark Smith", role: "guest" })).toBe(true);
    (pills[0] as HTMLElement).click();
    expect(personPanelOpen("p", { name: "Ana Lee", role: "host" })).toBe(true);
    expect(personPanelOpen("p", { id: "m1", name: "Mark Smith", role: "guest" })).toBe(false);
    // Pressed again, the same pill closes it.
    (pills[0] as HTMLElement).click();
    expect(personPanelOpen("p", { name: "Ana Lee", role: "host" })).toBe(false);
    expect(app.setMode).not.toHaveBeenCalled();
    (pills[2] as HTMLElement).click();
    expect(openAgentPanel).toHaveBeenLastCalledWith(p, "marble");
  });

  it("draws a one-word name right after an ARCI letter in an agent's reply as that person's pill, and marks the reader's", async () => {
    members.push({ id: "m5", name: "Andi", admitted: true, role: "owner" });
    try {
      const { chat } = await import("../chat");
      const view = await import("./threadTestHelpers");
      const draw = () => document.body.replaceChildren(view.chatView(p as never));
      const reply = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });
      chat.threads.set("p", [
        { type: "sent", id: "s1", at: 1, text: "who?", to: "p", label: "AD" }, reply("s1", 2, "[I] @Andi, anything you'd like? @Andi too."),
        { type: "sent", id: "s2", at: 3, text: "and me?", to: "p", label: "AD" }, reply("s2", 4, "[I] @Ana, it is up."),
      ] as never);
      for (let i = 0; i < 3; i++) {
        draw();
        await settle();
      }
      const [first, second] = [...document.querySelectorAll(".reply-body")];
      const drawn = (reply: Element) => [...reply.querySelectorAll(".arci, .mention")].map((m) => [m.textContent, m.classList.contains("person-mention")]);
      expect(drawn(first)).toEqual([["I", false], ["A@Andi", true], ["A@Andi", true]]);
      expect(drawn(second)).toEqual([["I", false], ["AL@Ana", true]]);
      expect([...document.querySelectorAll<HTMLElement>(".msg.names-you")].map((m) => m.dataset.msg)).toEqual(["s2#0"]);
    } finally {
      members.pop();
    }
  });

  it("leaves addresses and link words as written in a reply, and draws a group by its name", async () => {
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [
      { type: "sent", id: "s1", at: 1, text: "who?", to: "p", label: "AD" },
      { type: "reply", id: "s1", at: 2, file: "s1.md", seq: null, is_final: true, text: "Mail ana@mary.com, see [@Mary's notes](https://example.com/n), and @all please." },
    ] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const reply = document.querySelector(".reply-body")!;
    expect(reply.querySelectorAll(".person-mention")).toHaveLength(0);
    expect(reply.querySelector("a")!.querySelector("button")).toBeNull();
    expect([...reply.querySelectorAll(".mention")].map((m) => m.textContent)).toEqual(["@all"]);
    expect(reply.textContent).toContain("ana@mary.com");
  });

  it("sets apart the messages that name the reader, and the reader's name in them", async () => {
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    const mark = { author: { id: "m1", name: "Mark Smith", role: "guest" } };
    const sent = (id: string, at: number, text: string, more: object = {}) => ({ type: "sent", id, at, text, to: "p", label: "AD", ...more });
    chat.threads.set("p", [
      sent("name", 1, "@Ana and @Mary, is it up?", mark), { type: "reply", id: "name", at: 2, file: "n.md", seq: null, is_final: true, text: "@Ana Lee it is." },
      sent("all", 3, "@all lunch", mark), sent("people", 4, "@all-people lunch", mark), sent("agents", 5, "@all-agents stop", mark),
      sent("other", 6, "@Mary lunch?", mark), sent("code", 7, "Run `@Ana` as is", mark), sent("quote", 8, "> @Ana said so", mark),
      sent("mine", 9, "@all I am late"), sent("reminder", 10, "@Ana renew the domain"),
    ] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const set = [...document.querySelectorAll<HTMLElement>(".msg.names-you")];
    expect(set.map((m) => [m.dataset.msg, [...m.querySelectorAll(".mention.you")].map((x) => x.textContent)])).toEqual([
      ["name", ["AL@Ana"]],
      ["name#0", ["AL@Ana Lee"]],
      ["all", ["@all"]],
      ["people", ["@all-people"]],
      ["reminder", ["AL@Ana"]],
    ]);
  });

  it("sets apart an agent's message that names the reader in full, where someone else shares their first name", async () => {
    members.push({ id: "m4", name: "Ana Kim", admitted: true, role: "viewer" });
    try {
      const { chat } = await import("../chat");
      const view = await import("./threadTestHelpers");
      const draw = () => document.body.replaceChildren(view.chatView(p as never));
      const reply = (id: string, at: number, text: string) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });
      chat.threads.set("p", [
        { type: "sent", id: "s1", at: 1, text: "who?", to: "p", label: "AD" }, reply("s1", 2, "@Ana Lee it is."),
        { type: "sent", id: "s2", at: 3, text: "who else?", to: "p", label: "AD" }, reply("s2", 4, "@Ana Kim, or @Ana, not `@Ana Lee`."),
      ] as never);
      for (let i = 0; i < 3; i++) {
        draw();
        await settle();
      }
      expect([...document.querySelectorAll<HTMLElement>(".msg.names-you")].map((m) => m.dataset.msg)).toEqual(["s1#0"]);
    } finally {
      members.pop();
    }
  });

  it("shows a person's mention as a person pill with their face, and an agent's as its agent pill", async () => {
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [
      { type: "sent", id: "s1", at: 1, text: "@Ana-Lee and @mark, ask @marble", to: "p", label: "AD", author: { id: "m1", name: "Mark Smith", role: "guest" } },
    ] as never);
    // The room's people, then the host's own name, are read as the chat first draws.
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const pills = [...document.querySelectorAll(".msg .bubble :is(.mention, .agent-pill)")];
    expect(pills.map((m) => [m.textContent, m.classList.contains("person-mention"), m.classList.contains("agent-pill")])).toEqual([
      ["AL@Ana-Lee", true, false],
      ["MS@mark", true, false],
      ["@marble", false, true],
    ]);
    expect([pills[1].getAttribute("aria-description"), pills[1].hasAttribute("title")]).toEqual(["Mark Smith", false]);
    // Its @ is set apart, as an agent pill's is, so it takes no room but stays in a copy.
    expect([...pills].map((m) => m.querySelector(".mention-at")?.textContent)).toEqual(["@", "@", "@"]);
    expect(pills[0].querySelector(".person-name")?.textContent).toBe("@Ana-Lee");
    // Each person's pill opens their side panel: a room member by their id, the host as themself.
    const { personPanelOpen } = await import("./personPanel");
    (pills[1] as HTMLElement).click();
    expect(personPanelOpen("p", { id: "m1", name: "Mark Smith", role: "guest" })).toBe(true);
    (pills[0] as HTMLElement).click();
    expect(personPanelOpen("p", { name: "Ana Lee", role: "host" })).toBe(true);
    // The agent's pill opens that agent.
    expect(pills[2].tagName).toBe("BUTTON");
    (pills[2] as HTMLElement).click();
    expect(openAgentPanel).toHaveBeenLastCalledWith(p, "marble");
  });

  it("draws an agent's pill whatever case its @name is written in; a name no one has stays text; a first name an agent has is the agent's", async () => {
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "marble", role: "eng" }, { name: "mark", role: "eng" }] });
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [{ type: "sent", id: "s3", at: 1, text: "@Marble, @nobody and @Mark", to: "p", label: "AD" }] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const pills = [...document.querySelectorAll(".msg .bubble :is(.mention, .agent-pill)")];
    expect(pills.map((m) => [m.tagName, m.textContent, m.classList.contains("agent-pill")])).toEqual([
      // Written in another case, the pill names the agent as it is named.
      ["BUTTON", "@marble", true],
      // As the composer offers it, a name an agent holds goes to the agent, not Mark Smith the person.
      ["BUTTON", "@mark", true],
    ]);
    expect(document.querySelector(".msg .bubble")!.textContent).toContain("@nobody");
    expect(pills[0].getAttribute("aria-label")).toMatch(/^Details for @marble/);
    (pills[0] as HTMLElement).click();
    expect(openAgentPanel).toHaveBeenLastCalledWith(p, "marble");
  });

  it.each(["host", "guest"])("draws a person's whole name as the person where an agent has it too, and the agent's icon only on what the agent wrote (%s)", async (role) => {
    const guest = role === "guest";
    app.state.role = role;
    if (guest) app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: { name: "Ana" }, people: ["Mary"], access: "collaborator", admitted: true, outbox: [], held: [] }];
    else signedIn.person = { user_id: "u1", name: "Ana" };
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous", backend: "claude" }, { name: "Mary", role: "eng", backend: "claude" }, { name: "cx-1", role: "eng", backend: "claude" }] });
    const { agents } = await import("../agents");
    agents.aliases.p = { "cx-1": "Ana" };
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const text = "@Ana and @mary: Ana told Mary (@Mary)";
    chat.threads.set("p", [
      { type: "sent", id: "s6", at: 1, text, to: "p", cook: "Mary", label: "Mary", author: { id: "m2", name: "Mary", role: "guest" } },
      { type: "reply", id: "s6", at: 2, file: "s6.md", seq: null, is_final: true, text },
    ] as never);
    for (let i = 0; i < 3; i++) {
      document.body.replaceChildren(view.chatView(p as never));
      await settle();
    }
    for (const words of [".msg .bubble", ".reply-body"]) {
      const said = document.querySelector(words)!;
      expect([...said.querySelectorAll(".person-mention")].map((m) => m.textContent)).toEqual(["A@Ana", "M@mary"]);
      expect(said.querySelectorAll(".agent-pill, .kind")).toHaveLength(0);
    }
    const faces = [...document.querySelectorAll(".msg.spoken > .who > .msg-face")];
    expect(faces.map((f) => f.getAttribute("aria-label") ?? f.textContent)).toEqual(["M", "Claude Code"]);
  });

  it.each(["host", "guest"])("never draws an agent inside a person's whole name of two words, and still draws one whose name is the first of them (%s)", async (role) => {
    const guest = role === "guest";
    app.state.role = role;
    if (guest) app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: { name: "Ana" }, people: ["Mark Smith", "Mark O'Neil"], access: "collaborator", admitted: true, outbox: [], held: [] }];
    else members.push({ id: "m4", name: "Mark O'Neil", admitted: true, role: "collaborator" });
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "Mark", role: "eng", backend: "claude" }] });
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const text = "Mark Smith's copy, **Mark Smith**, [Mark Smith](https://x.test), `Mark Smith`, mark smith/Mark O’Neil. @Mark Smith, _ask @mark smith_ and @Mark Smith.\n\n> @Mark Smith\n\nMark, @mark or Mark Smithson? Mark Smith";
    chat.threads.set("p", [
      { type: "sent", id: "s7", at: 1, text, to: "p", label: "AD" },
      { type: "reply", id: "s7", at: 2, file: "s7.md", seq: null, is_final: true, text },
    ] as never);
    try {
      for (let i = 0; i < 3; i++) {
        document.body.replaceChildren(view.chatView(p as never));
        await settle();
      }
      for (const words of [".msg .bubble", ".reply-body"]) {
        const said = document.querySelector(words)!;
        expect([...said.querySelectorAll(".agent-pill")].map((m) => m.textContent)).toEqual(["Mark", "@Mark", "Mark"]);
        expect([...said.querySelectorAll(".person-mention")].map((m) => m.textContent).slice(0, 3)).toEqual(["MS@Mark Smith", "MS@mark smith", "MS@Mark Smith"]);
      }
    } finally {
      members.splice(3);
    }
  });

  describe("a person's whole name whose first word an agent has", () => {
    /** Who each of `texts` goes to, and the pills it is drawn with as it is written and once sent. */
    async function sent(role: string, texts: string[], more: { agents?: string[]; aliases?: Record<string, string>; chief?: string; name?: string; bots?: Record<string, string> } = {}) {
      const here = { ...p, chief: more.chief ?? p.chief, name: more.name ?? p.name };
      app.state.projects = [here];
      app.state.role = role;
      members.push({ id: "m4", name: "Dragon Lee", admitted: true, role: "collaborator" });
      if (role === "guest") app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: { name: "Ana" }, people: ["Dragon Lee"], access: "collaborator", admitted: true, outbox: [], held: [] }];
      app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, ...(more.agents ?? ["dragon", "wren"]).map((name) => ({ name, role: "eng", backend: "claude" }))] });
      const { agents } = await import("../agents");
      agents.aliases.p = more.aliases ?? {};
      const usual = call.getMockImplementation()!;
      try {
        const { chat, draftRecipients, sendMessage } = await import("../chat");
        const { knownMentions, sentWords } = await import("./chatView");
        chat.bots.aliases = more.bots ?? {};
        if (more.bots) call.mockImplementation(async (cmd, a) => (cmd === "bot_send" ? { chat: "cht_1", baseline: null, sent_uid: null, outcome_unknown: true } : usual(cmd, a)));
        chat.threads.set("p", []);
        const { text: box, type } = await composerOn();
        const out = [];
        for (const text of texts) {
          await type(text);
          expect(box.value).toBe(text);
          const draft = [...document.querySelectorAll(".vc-ghost-draft .vc-mark")].map((m) => m.textContent);
          call.mockClear();
          const goes = draftRecipients(here as never, text);
          await sendMessage(here as never, text);
          const to = call.mock.calls.filter(([cmd]) => cmd === "chat_send" || cmd === "bot_send").map(([cmd, a]) => (cmd === "bot_send" ? "Plow" : a!.cook ?? "Concierge"));
          const drawn = document.createElement("div");
          drawn.append(...sentWords(here as never, text, knownMentions(here as never), "s"));
          const pills = (kind: string) => [...drawn.querySelectorAll(kind)].map((m) => m.textContent!.replace(/^.*@/, ""));
          out.push({ to, goes, draft, people: pills(".person-mention"), agents: pills(".agent-pill") });
        }
        return out;
      } finally {
        call.mockImplementation(usual);
        members.splice(3);
        app.state.projects = [p];
        agents.aliases.p = {};
      }
    }

    it.each(["host", "guest"])("goes to no agent, and is drawn as the person as it is written and once sent (%s)", async (role) => {
      const texts = ["@Dragon Lee can you look?", "Could @Dragon Lee look?", "thanks @dragon lee", "@DRAGON LEE, look."];
      expect(await sent(role, texts)).toEqual(["Dragon Lee", "Dragon Lee", "dragon lee", "DRAGON LEE"].map((name) => ({ to: ["Concierge"], goes: [], draft: [`@${name}`], people: [name], agents: [] })));
    });

    it("leaves the agent's own @name beside it the agent's", async () => {
      expect(await sent("host", ["@Dragon Lee and @Dragon, look", "@Dragon ask @Dragon Lee", "@Dragon Leeds?"])).toEqual([
        { to: ["dragon"], goes: ["dragon"], draft: ["@Dragon Lee", "@Dragon"], people: ["Dragon Lee"], agents: ["dragon"] },
        { to: ["dragon"], goes: ["dragon"], draft: ["@Dragon", "@Dragon Lee"], people: ["Dragon Lee"], agents: ["dragon"] },
        { to: ["dragon"], goes: ["dragon"], draft: ["@Dragon"], people: [], agents: ["dragon"] },
      ]);
      // An invited person's goes to the agent it starts by naming.
      const guest = await sent("guest", ["@Dragon ask @Dragon Lee", "@Dragon Lee and @Dragon, look"]);
      expect(guest.map((m) => m.to)).toEqual([["dragon"], ["Concierge"]]);
    });

    it("chooses no Concierge, project or Plow chat by its first word", async () => {
      const agents = ["wren"];
      const other = { ...p, id: "q", name: "Dragon", chief: "Kit" };
      const bot = await sent("host", ["@Dragon Lee can you look?", "@Dragon can you look?"], { agents, bots: { dragon: "cht_1" } });
      expect(bot.map((m) => m.to)).toEqual([["Concierge"], ["Plow"]]);
      const { sendMessage } = await import("../chat");
      members.push({ id: "m4", name: "Dragon Lee", admitted: true, role: "collaborator" });
      try {
        // By its project's name, and by its Concierge's.
        for (const there of [other, { ...other, name: "Site", chief: "Dragon" }]) {
          app.state.projects = [p, there];
          call.mockClear();
          for (const text of ["@Dragon Lee can you look?", "@Dragon can you look?"]) await sendMessage(p as never, text);
          expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send").map(([, a]) => a!.to)).toEqual(["p", "q"]);
        }
      } finally {
        members.splice(3);
        app.state.projects = [p];
      }
    });

    it.each(["host", "guest"])("still reaches the agent where an agent or the Concierge has the whole name too (%s)", async (role) => {
      const text = ["@Dragon Lee can you look?"];
      const to = async (more: Parameters<typeof sent>[2]) => (await sent(role, text, more))[0].to;
      expect(await to({ agents: ["dragon", "dragon-lee"] })).toEqual(["dragon"]);
      expect(await to({ aliases: { dragon: "Dragon Lee" } })).toEqual(["dragon"]);
      expect(await to({ chief: "Dragon Lee" })).toEqual(["dragon"]);
    });

    it.each(["host", "guest"])("goes to no agent from the New chat page either (%s)", async (role) => {
      app.state.role = role;
      members.push({ id: "m4", name: "Dragon Lee", admitted: true, role: "collaborator" });
      if (role === "guest") app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: { name: "Ana" }, people: ["Dragon Lee"], access: "collaborator", admitted: true, outbox: [], held: [] }];
      app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "dragon", role: "eng" }] });
      try {
        const { newChatPage, openNewChat } = await import("./newChat");
        await import("./chatView");
        const draw = () => document.body.replaceChildren(newChatPage(p as never));
        app.render.mockImplementation(draw);
        await openNewChat(p as never);
        await settle();
        const write = (el: HTMLInputElement | HTMLTextAreaElement, words: string) => {
          el.value = words;
          el.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const to = async (words: string) => {
          const find = document.querySelector<HTMLInputElement>(".new-chat-find")!;
          write(find, "general");
          find.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
          write(document.querySelector<HTMLTextAreaElement>(".new-chat-page textarea")!, words);
          call.mockClear();
          document.querySelector(".new-chat-page form")!.dispatchEvent(new Event("submit", { cancelable: true }));
          await vi.waitFor(() => expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(1));
          // Sent, the page is empty again, for the next one.
          await vi.waitFor(() => expect(document.querySelector(".new-chat-tag")).toBeNull());
          const [, a] = call.mock.calls.find(([cmd]) => cmd === "chat_send")!;
          expect(a!.text).toBe(words);
          return a!.cook ?? "Concierge";
        };
        expect(await to("@Dragon Lee can you look?")).toBe("Concierge");
        expect(await to("@Dragon ask @Dragon Lee")).toBe("dragon");
      } finally {
        members.splice(3);
      }
    });

    it("holds in every line of a long message, and for the name a person has now", async () => {
      app.state.role = "guest";
      const named = (name: string) => (app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: { name: "Ana" }, people: [name], access: "collaborator", admitted: true, outbox: [], held: [] }]);
      app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "dragon", role: "eng", backend: "claude" }] });
      const { sendMessage } = await import("../chat");
      const { knownMentions, sentWords } = await import("./chatView");
      const LINES = 120;
      const read = async (name: string) => {
        const text = Array.from({ length: LINES }, (_, i) => `@${name} has part ${i}, **then** someone else.`).join("\n\n");
        call.mockClear();
        await sendMessage(p as never, text);
        const drawn = document.createElement("div");
        drawn.append(...sentWords(p as never, text, knownMentions(p as never), "s"));
        const pills = (kind: string) => [...drawn.querySelectorAll(kind)].map((m) => m.textContent!.replace(/^.*@/, ""));
        return { to: call.mock.calls.find(([cmd]) => cmd === "chat_send")![1]!.cook ?? "Concierge", people: pills(".person-mention"), agents: pills(".agent-pill") };
      };
      const person = (name: string) => ({ to: "Concierge", people: Array(LINES).fill(name), agents: [] });
      const agent = { to: "dragon", people: [], agents: Array(LINES).fill("dragon") };
      named("Dragon Lee");
      expect(await read("Dragon Lee")).toEqual(person("Dragon Lee"));
      expect(await read("Dragon Moss")).toEqual(agent);
      // Renamed: the new name is theirs, and the old one is the agent's first word again.
      named("Dragon Moss");
      expect(await read("Dragon Moss")).toEqual(person("Dragon Moss"));
      expect(await read("Dragon Lee")).toEqual(agent);
    });

    it("stays whole in the message sent with a task it is about", async () => {
      app.state.role = "guest";
      app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: { name: "Ana" }, people: ["Dragon Lee"], access: "collaborator", admitted: true, outbox: [], held: [] }];
      app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "dragon", role: "eng" }] });
      const { referTo } = await import("./composer");
      const { type } = await composerOn();
      referTo(p as never, "yoke-1");
      await type("@Dragon Lee can you look?");
      document.querySelector<HTMLButtonElement>(".vc-send")!.click();
      await vi.waitFor(() => expect(call.mock.calls.filter(([cmd]) => cmd === "chat_send")).toHaveLength(1));
      const [, a] = call.mock.calls.find(([cmd]) => cmd === "chat_send")!;
      expect([a!.cook, a!.text]).toEqual([undefined, "re: yoke-1 @Dragon Lee can you look?"]);
    });
  });

  it("draws an agent mentioned by the name it is shown by as its pill, which opens it", async () => {
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "marble", role: "eng" }] });
    const { agents } = await import("../agents");
    agents.aliases.p = { marble: "Pebble" };
    try {
      const { chat } = await import("../chat");
      const view = await import("./threadTestHelpers");
      const draw = () => document.body.replaceChildren(view.chatView(p as never));
      chat.threads.set("p", [{ type: "sent", id: "s5", at: 1, text: "ask @Pebble", to: "p", label: "AD" }] as never);
      for (let i = 0; i < 3; i++) {
        draw();
        await settle();
      }
      const pills = [...document.querySelectorAll<HTMLElement>(".msg .bubble .agent-pill")];
      expect(pills.map((m) => [m.textContent, m.dataset.agent])).toEqual([["@Pebble", "marble"]]);
      expect(pills[0].getAttribute("aria-label")).toMatch(/^Details for @Pebble/);
      pills[0].click();
      expect(openAgentPanel).toHaveBeenLastCalledWith(p, "marble");
    } finally {
      delete agents.aliases.p;
    }
  });

  it("doesn't guess between two agents whose names differ only in case", async () => {
    app.state.status.set("p", { agents: [{ name: "sous", role: "sous" }, { name: "Fern", role: "eng" }, { name: "fern", role: "eng" }] });
    const { chat } = await import("../chat");
    const view = await import("./threadTestHelpers");
    const draw = () => document.body.replaceChildren(view.chatView(p as never));
    chat.threads.set("p", [{ type: "sent", id: "s4", at: 1, text: "@fern and @FERN", to: "p", label: "AD" }] as never);
    for (let i = 0; i < 3; i++) {
      draw();
      await settle();
    }
    const pills = [...document.querySelectorAll(".msg .bubble :is(.mention, .agent-pill)")];
    expect(pills.map((m) => [m.textContent, m.classList.contains("agent-pill")])).toEqual([["@fern", true], ["@FERN", false]]);
  });

  it("spells a person's name as they do in their pill's description or hover text, whether or not it opens their page", async () => {
    members.push({ id: "m4", name: "drodio", admitted: true, role: "collaborator" });
    try {
      const { chat } = await import("../chat");
      const view = await import("./threadTestHelpers");
      chat.threads.set("p", [{ type: "sent", id: "s3", at: 1, text: "@drodio look", to: "p", label: "AD" }] as never);
      for (let i = 0; i < 3; i++) {
        document.body.replaceChildren(view.chatView(p as never));
        await settle();
      }
      const pill = () => document.querySelector<HTMLElement>(".msg .bubble .person-mention")!;
      expect([pill().tagName, pill().getAttribute("aria-description")]).toEqual(["BUTTON", "DROdio"]);
      expect(pill().textContent, "what was written stays").toContain("@drodio");
      members[3].id = "";
      chat.threads.set("p", [{ type: "sent", id: "s4", at: 1, text: "@drodio look", to: "p", label: "AD" }] as never);
      document.body.replaceChildren(view.chatView(p as never));
      expect([pill().tagName, pill().title]).toEqual(["SPAN", "DROdio"]);
    } finally {
      members.splice(3);
    }
  });

  it("offers and draws a person typed without their name's accents, or with them", async () => {
    members.push({ id: "m4", name: "Łukasz Nowak", admitted: true, role: "collaborator" }, { id: "m5", name: "Zoë", admitted: true, role: "viewer" });
    try {
      const { type, rows } = await composerOn();
      await type("hi @lu");
      expect(rows()).toEqual(["Łukasz Nowak"]);
      await type("hi @Zoë");
      expect(rows()).toEqual(["Zoë"]);
      const { chat } = await import("../chat");
      const view = await import("./threadTestHelpers");
      const draw = () => document.body.replaceChildren(view.chatView(p as never));
      chat.threads.set("p", [{ type: "sent", id: "s2", at: 1, text: "@Lukasz and @Zoë", to: "p", label: "AD" }] as never);
      for (let i = 0; i < 3; i++) {
        draw();
        await settle();
      }
      expect([...document.querySelectorAll(".msg .bubble .person-mention")].map((m) => m.getAttribute("aria-description"))).toEqual(["Łukasz Nowak", "Zoë"]);
    } finally {
      members.splice(3);
    }
  });

  it("offers the host themself in a project no one else has joined, to leave a reminder, and draws it as their pill", async () => {
    const saved = members.splice(0);
    try {
      const { type, rows } = await composerOn();
      await type("note to self @an");
      expect(rows()).toEqual(["Ana Lee You"]);
      const { chat } = await import("../chat");
      const view = await import("./threadTestHelpers");
      chat.threads.set("p", [{ type: "sent", id: "r1", at: 1, text: "@Ana renew the domain", to: "p", label: "AD" }] as never);
      for (let i = 0; i < 3; i++) {
        document.body.replaceChildren(view.chatView(p as never));
        await settle();
      }
      expect([...document.querySelectorAll(".msg .bubble .person-mention")].map((m) => m.textContent)).toEqual(["AL@Ana"]);
    } finally {
      members.push(...saved);
    }
  });

  it("offers a guest the host and the room's other people, then themself", async () => {
    app.state.role = "guest";
    app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: { name: "Ana Lee" }, access: "collaborator", admitted: true }];
    const { type } = await composerOn();
    await type("hi @");
    expect([...document.querySelectorAll(".mentions li[data-kind=people]")].map((li) => li.textContent).filter((r) => !r!.startsWith("@all"))).toEqual(["Ana Lee", "Mark Smith", "Sam You"]);
  });

  const offered = () => [...document.querySelectorAll(".mentions li[data-kind=people]")].map((li) => li.textContent).filter((r) => !r!.startsWith("@all"));

  it("offers everyone the room's view names in the browser, where the host's own name may not have come yet", async () => {
    app.state.role = "guest";
    app.state.joined = [{ room: "p", member: "m9", name: "Ana Test", host: null, people: ["Ana", "Mark Smith", "Ana Test"], access: "owner", admitted: true }];
    const { type } = await composerOn();
    await type("hi @");
    expect(offered()).toEqual(["Ana", "Mark Smith", "Ana Test You"]);
    expect(call.mock.calls.filter(([cmd]) => cmd === "room_accountable")).toEqual([]);
  });

  it("marks a mention of the host by their Mac's account name as theirs too, unless a member has that name", async () => {
    signedIn.person = { user_id: "u1", name: "Dana" };
    const { type, rows } = await composerOn();
    const { ownHandles, selfHandles } = await import("./chatView");
    expect(selfHandles(p as never)).toEqual(["Dana", "Ana", "Ana-Lee"]);
    expect(ownHandles(p as never)).toEqual(expect.arrayContaining(["Dana", "Ana", "Ana-Lee"]));
    // Offered once, by the name they go by.
    await type("@");
    expect(rows().filter((r) => r!.endsWith("You"))).toEqual(["Dana You"]);
    members.push({ id: "m4", name: "Ana Lee", admitted: true, role: "collaborator" });
    try {
      expect(selfHandles(p as never)).toEqual(["Dana"]);
      // A first name two people share is no one's, the Mac's account name included.
      members.splice(3, 1, { id: "m4", name: "Ana Kim", admitted: true, role: "collaborator" }, { id: "m5", name: "Ana Fox", admitted: true, role: "collaborator" });
      expect(selfHandles(p as never)).toEqual(["Dana", "Ana-Lee"]);
      signedIn.person = { user_id: "u1", name: "Ana Rodio" };
      members.pop();
      expect(selfHandles(p as never)).toEqual(["Ana-Rodio", "Ana-Lee"]);
    } finally {
      members.splice(3);
    }
  });

  it("offers everyone let in to a project on the server, whatever their role", async () => {
    app.state.role = "guest";
    const person = (id: string, name: string, role: string, admitted = true) => ({ id, name, photo: null, role, admitted, online: false });
    const people = [person("u1", "Ana Lee", "owner"), person("m9", "Sam", "collaborator"), person("u2", "Mary", "viewer"), person("u3", "Wren Ito", "viewer", false), person("u4", "Someone with no name", "viewer")];
    app.state.joined = [{ room: "p", member: "m9", name: "Sam", host: null, server: { requests: {}, mine: false, people }, access: "collaborator", admitted: true }];
    const { type } = await composerOn();
    await type("hi @");
    expect(offered()).toEqual(["Ana Lee", "Mary", "Sam You"]);
  });
});
