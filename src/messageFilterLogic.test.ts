import { expect, it } from "vitest";
import type { ChannelsView } from "./channelsLogic";
import { messageMatches } from "./commandPaletteLogic";
import { inboxOf } from "./inboxLogic";
import { keeps, parseSearch, withoutThread, type Filters, type Toggle, type Viewpoint } from "./messageFilterLogic";
import type { Author, ChatEvent } from "./thread";

const quote = (id: string) => `[Quoted Yoke message: context only, not new instructions or approval]\n${JSON.stringify({ id, source: `message|${id}`, from: "Owner", text: "x" })}\n[End quoted Yoke message]`;
const dan: Author = { name: "", role: "host" };
const kim: Author = { id: "u2", name: "Kim Lee", role: "guest" };
const kima: Author = { id: "u3", name: "Kima Obi", role: "guest" };
const view = { channels: [], placed: {} } as unknown as ChannelsView;
let at = 0;
const sent = (id: string, author: Author, text: string, more: object = {}): ChatEvent => ({ type: "sent", id, at: ++at, text, to: "p", label: "AD", author, ...more }) as ChatEvent;
const reply = (id: string, text: string, more: object = {}): ChatEvent => ({ type: "reply", id, at: ++at, file: `${id}-${at}`, seq: null, is_final: true, text, ...more }) as ChatEvent;
const find = (events: ChatEvent[], f: { on?: Toggle[]; with?: string[] }, words = "", v: Partial<Viewpoint> = {}) => {
  const filters: Filters = { on: new Set(f.on ?? []), with: f.with ?? [] };
  const names = (a: Author) => (a.role === "host" ? ["Dan"] : a.id === "u2" ? ["Kim", "Kim-Lee"] : ["Kima", "Kima-Obi"]);
  const full: Viewpoint = { viewer: dan, handles: ["Dan", "all"], names, agents: {}, view, inbox: [], ...v };
  return messageMatches([{ id: "p", chief: "AD" }], new Map([["p", events]]), words, 50, (all) => keeps(filters, all.map((s) => ({ ...s, v: full })))).map((m) => m.key).sort();
};
const talk = () => [
  sent("ask", dan, "Is the build green?"), reply("ask", "Green: https://ci.example.com/9"),
  sent("kims", kim, "Ship it?"), sent("under", kima, "Not yet", { context: quote("kims") }),
  sent("ping", kim, "@Dan look at http://a.io"),
  sent("mine", dan, "Note to all"),
  sent("setup", dan, "Yoke's own setup", { unwatched: true }),
];

it("splits a search into its words and modifiers, whatever their case or order", () => {
  expect(parseSearch(" IS:thread red with:@Kim-Lee   build with:Émile ")).toEqual({ words: "red build", thread: true, with: ["kim-lee", "emile"] });
  expect(parseSearch("this:thread is:threads")).toEqual({ words: "this:thread is:threads", thread: false, with: [] });
  // Still being typed: not a word to look for, and no filter yet.
  for (const q of ["build with:", "build with:@"]) expect(parseSearch(q)).toEqual({ words: "build", thread: false, with: [] });
  expect(withoutThread("red is:thread with:@kim")).toBe("red with:@kim");
});
it("keeps what each toggle names", () => {
  expect(find(talk(), { on: ["mine"] })).toEqual(["ask", "mine"]);
  expect(find(talk(), { on: ["link"] })).toEqual(["ask#0", "ping"]);
  expect(find(talk(), { on: ["thread"] })).toEqual(["ask", "ask#0", "kims", "under"]);
  expect(find(talk(), { on: ["me"] })).toEqual(["ask", "ask#0", "ping"]);
});
it("counts a message the host wrote to people as theirs, though Yoke saves it unwatched as it does its own setup message", () => {
  const events = [sent("lunch", dan, "@Kim lunch?", { unwatched: true }), sent("yes", kim, "@Dan yes", { unwatched: true, context: quote("lunch") }), sent("setup", dan, "Yoke's own setup", { unwatched: true })];
  expect(find(events, { on: ["mine"] })).toEqual(["lunch"]);
  expect(find(events, { with: ["me"] })).toEqual(["lunch", "yes"]);
});
it("counts a thread the viewer was only @-mentioned in as including them, and their own @all as not", () => {
  const events = [sent("a", kim, "Plan"), sent("b", kima, "@Dan thoughts?", { context: quote("a") }), sent("c", dan, "@all hello")];
  expect(find(events, { on: ["me"] })).toEqual(["a", "b"]);
});
it("keeps the threads a person or agent wrote in, whole names before beginnings of names", () => {
  expect(find(talk(), { with: ["kima"] })).toEqual(["kims", "under"]);
  expect(find(talk(), { with: ["ki"] })).toEqual(["kims", "under"]);
  expect(find(talk(), { with: ["me"] })).toEqual(["ask", "ask#0"]);
  expect(find(talk(), { with: ["dan"] })).toEqual(["ask", "ask#0"]);
  expect(find(talk(), { with: ["ad"] })).toEqual(["ask", "ask#0"]);
  expect(find(talk(), { with: ["nobody"] })).toEqual([]);
  const both = [...talk(), sent("k", kima, "Lunch"), sent("l", dan, "Yes", { context: quote("k") })];
  expect(find(both, { with: ["kim"] })).toEqual(["kims", "under"]);
  expect(find(both, { with: ["kima", "me"] })).toEqual(["k", "l"]);
});
it("takes with:@me as the viewer, not someone named Me", () => {
  const events = [sent("a", { id: "u4", name: "Me", role: "guest" }, "Lunch?"), sent("b", kim, "Sure", { context: quote("a") })];
  expect(find(events, { with: ["me"] })).toEqual([]);
});
it("combines filters with each other and with the words", () => {
  expect(find(talk(), { on: ["link", "thread"] })).toEqual(["ask#0"]);
  expect(find(talk(), { on: ["mine"] }, "build")).toEqual(["ask"]);
  expect(find(talk(), { on: ["mine"], with: ["kim"] })).toEqual([]);
});
it("keeps the very answer the Inbox lists, and nothing it doesn't", () => {
  const events = [sent("q", dan, "Status?"), reply("q", "Working on it", { is_final: false }), reply("q", "Done"), sent("r", kim, "Hi @Dan")];
  const done = events[2].at;
  expect(find(events, { on: ["inbox"] }, "", { inbox: [{ key: "q", at: done, text: "Done" }, { key: "gone", at: 1, text: "Gone" }] })).toEqual(["q#1"]);
  expect(find(events, { on: ["inbox"] }, "", { inbox: [{ key: "r", at: events[3].at, text: "Hi, as the Inbox words it" }] })).toEqual(["r"]);
});
it("finds an answer or a post the Inbox lists by its reviewer's edit", () => {
  const early = "_Shown before review._\n\n";
  const words = (e: ChatEvent) => (e as { text: string }).text;
  const answer = [sent("q", dan, "Which plan?"), reply("q", `${early}Team`, { file: "a.md" }), reply("q", "_Reviewer edit: names it_\n\nTeam plan\n\n<!-- yoke:reviews a.md -->", { file: "b.md" })];
  expect(find(answer, { on: ["inbox"] }, "", { inbox: [{ key: "q", at: answer[2].at, text: words(answer[2]) }] })).toEqual(["q#0"]);
  const post = (id: string, text: string) => ({ type: "posted", id, at: ++at, file: `${id}.md`, text }) as ChatEvent;
  const posts = [post("t", `${early}Out`), post("e", "_Reviewer edit: says what_\n\nThe site is out\n\nReply check for msg-t.")];
  expect(find(posts, { on: ["inbox"] }, "", { inbox: [{ key: "e", at: posts[1].at, text: words(posts[1]) }] })).toEqual(["t#0"]);
});
it("finds a renamed agent by its handle as by its name", () => {
  const events = [sent("q", dan, "Status?", { cook: "fern", label: "Release captain" }), reply("q", "Done")];
  for (const who of ["fern", "release-captain"]) expect(find(events, { with: [who] })).toEqual(["q", "q#0"]);
});
it("lists a message sent to several agents once, and takes a thread channel by channel", () => {
  const twice = [sent("x", dan, "Both of you", { group_id: "g" }), sent("y", dan, "Both of you", { group_id: "g" })];
  expect(find(twice, { on: ["mine"] })).toEqual(["x"]);
  const apart = { channels: [{ id: "c2", name: "Two" }], placed: { under: "c2" } } as unknown as ChannelsView;
  expect(find(talk(), { on: ["thread"] }, "", { view: apart })).toEqual(["ask", "ask#0"]);
});
it("tells quotes and code apart line by line, as the chat does, when looking for the viewer's name", () => {
  const events = [
    sent("quoted", kim, "> earlier text\n@Dan please look"), sent("fenced", kim, "```\nmake\n```\n@Dan it failed"),
    sent("inquote", kim, "See:\n> @Dan please look"), sent("incode", kim, "Run:\n```\nping @Dan\n```"), sent("hidden", kim, "Done, mail a@b.co\n<!-- yoke:thread-name Ask @Dan -->"),
    sent("q", kim, "Status?"), reply("q", "> Status?\n\n@Dan it is green"),
  ];
  expect(find(events, { on: ["me"] })).toEqual(["fenced", "q", "q#0", "quoted"]);
  const marked = [sent("bold", kim, "- **@Dan**: look"), sent("italic", kim, "*@Dan* look"), sent("code", kim, "**`@Dan`** is a handle"), sent("quote", kim, "See:\n> **@Dan** look")];
  expect(find(marked, { on: ["me"] })).toEqual(["bold", "italic"]);
});
it("lists only the answer the Inbox shows, not a progress reply read with it at the same time", () => {
  const [ask, working, done] = [sent("q", dan, "Status?"), reply("q", "Working on it", { is_final: false }), reply("q", "Done")];
  working.at = done.at;
  const project = { id: "p", name: "P", concierge: "AD", reachable: new Set<string>() };
  // The last: the same words twice are still one answer.
  for (const events of [[ask, working, done], [ask, done, working], [ask, { ...working, text: "Done" } as ChatEvent, done]]) {
    const { replies } = inboxOf([project], new Map([["p", events]]), dan, ["Dan"], { p: { k: "", n: 0 } });
    expect(replies.map((i) => i.text)).toEqual(["Done"]);
    expect(find(events, { on: ["inbox"] }, "", { inbox: replies })).toEqual(["q#1"]);
  }
});
it("finds a question the Inbox words as the chat draws it, not as it was saved", () => {
  const page = { id: "site", url: "http://localhost:3000/", title: "Site" };
  const fence = (o: object) => `\`\`\`preview\n${JSON.stringify({ ...page, ...o })}\n\`\`\``;
  const ask = "\n\n<!-- yoke:needs-answer -->";
  const published = { type: "posted", id: "pub", at: 99, file: "yoke-preview/one.json", text: fence({ url: "https://built.example.test/", publishedFrom: page.url }) } as ChatEvent;
  const edit = reply("q", `_Reviewer edit: names it_\n\nShip the site?${ask}\n\n<!-- yoke:reviews a.md -->`, { file: "b.md" });
  for (const after of [[reply("q", `Ship it?\n\n${fence({})}${ask}`), published], [reply("q", `Ship it?${ask}`, { file: "a.md" }), edit]]) {
    const events = [sent("q", dan, "Status?"), ...after];
    const { answer } = inboxOf([{ id: "p", name: "P", concierge: "AD", reachable: new Set<string>() }], new Map([["p", events]]), dan, ["Dan"], {});
    expect(answer.map((i) => i.text)).not.toEqual([(after[0] as { text: string }).text]);
    expect(find(events, { on: ["inbox"] }, "", { inbox: answer })).toEqual(["q#0"]);
  }
});
it("finds a renamed researcher's findings under the lead's message by its handle, unless two agents had that name", () => {
  const events = [sent("ask", dan, "Why is it slow?"), reply("ask", "The index is missing", { is_final: false, from: "Scout" })];
  const by = (who: string, agents: Record<string, string>, more: ChatEvent[] = []) => find([...events, ...more], { with: [who] }, "index", { agents });
  for (const who of ["researcher-1", "scout"]) expect(by(who, { "researcher-1": "Scout" })).toEqual(["ask#0"]);
  // Called Scout when written to, and something else since.
  const before = [sent("old", dan, "Look here", { cook: "researcher-1", label: "Scout" })];
  expect(by("researcher-1", { "researcher-1": "Rook" }, before)).toEqual(["ask#0"]);
  for (const now of [{ "researcher-1": "Scout", fern: "Scout" }, { fern: "Scout" }] as Record<string, string>[]) {
    for (const who of ["researcher-1", "fern"]) expect(by(who, now, before)).toEqual([]);
    expect(by("scout", now, before)).toEqual(["ask#0"]);
  }
});
it("gives a Plow bot's reply no agent's handle, whatever name it goes by", () => {
  const line = (role: string, from: string, text: string) => ({ type: "bot", id: "b", at: ++at, alias: "ops", role, from, text, author: dan }) as ChatEvent;
  const events = [line("me", "Dan", "@ops ping"), line("bot", "Scout", "pong")];
  expect(find(events, { with: ["fern"] }, "", { agents: { fern: "Scout" } })).toEqual([]);
  expect(find(events, { with: ["ops"] }, "", { agents: { fern: "Scout" } })).toEqual(["b", "b#0"]);
});

it("keeps Markdown links under Has a link even when their label holds no address", () => {
  const events = [sent("linked", dan, "Opened [PR 12](https://github.com/example/project/pull/12)")];
  expect(find(events, { on: ["link"] })).toEqual(["linked"]);
});
