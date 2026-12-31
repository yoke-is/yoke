// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => false }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { call, state, type GuestView } from "./app";
import { cardDraft, cardPostGoing, forgetCardDrafts, keepCardDraft } from "./cardDrafts";
import { loadLastSync, saveLastSync } from "./components/syncOutcomeLogic";
import { becomeGuest } from "./guest";
import { keepAsks, keptAsks, setAskHandled } from "./mergeAskStore";
import { resetMoved } from "./movedProjects";
import { addTaskNews, readTaskNews, seenTaskNews } from "./taskNews";

/** A made-up word, in everything the window is given of the project. */
const MARK = "zqxv";

const news = (project: string, id: string) => addTaskNews(project, [{ change: { id, title: `${MARK} ${project}`, to: "blocked" }, why: "accountable" }], 1);
const ask = (project: string, id: string) => keepAsks(project, [{ project, id, title: `${MARK} ${project}`, prs: [] }]);

function fill(project: string) {
  news(project, "t-1");
  ask(project, "t-2");
  keepCardDraft(project, "t-3", `${MARK} ${project}`);
  saveLastSync(project, { at: 1, words: `${MARK} ${project}`, failed: true });
}

/** Everything in the window's storage that has the mark, and whose it is. */
const found = () => Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!)
  .flatMap((k) => (localStorage.getItem(k)!.match(new RegExp(`${MARK} \\w+`, "g")) ?? []).map((m) => `${k.replace(/\.[^.]*$/, (s) => (s === ".p" || s === ".q" ? "" : s))} ${m.slice(MARK.length + 1)}`))
  .sort();

const listed = (...projects: { id: string; moved?: boolean | null }[]) => {
  invoke.mockResolvedValueOnce(projects);
  return call("list_projects");
};

beforeEach(() => {
  seenTaskNews();
  for (const p of ["p", "q"]) {
    keepAsks(p, []);
    forgetCardDrafts(p);
  }
  resetMoved();
  localStorage.clear();
});

describe("a project that moved to its server", () => {
  it("leaves none of its words in the window's storage, and other projects' stay", async () => {
    fill("p");
    fill("q");
    const all = ["yoke.boardSync", "yoke.card-drafts", "yoke.inbox.mergeAsks", "yoke.inbox.tasks"];
    expect(found()).toEqual(all.flatMap((k) => [`${k} p`, `${k} q`]));
    await listed({ id: "p", moved: true }, { id: "q", moved: false });
    expect(found()).toEqual(all.map((k) => `${k} q`));
  });

  it("writes no new ones, while this window still shows them", async () => {
    await listed({ id: "p", moved: true }, { id: "q", moved: false });
    fill("p");
    const sent = cardPostGoing("p", "t-4", `${MARK} p`);
    expect(found()).toEqual([]);
    sent();
    expect(found()).toEqual([]);
    expect(loadLastSync("p")).toBeNull();
    // Another project's writes don't carry it along.
    fill("q");
    expect(found().filter((f) => f.endsWith(" p"))).toEqual([]);
    expect(readTaskNews().map((n) => n.project).sort()).toEqual(["p", "q"]);
    expect(keptAsks().map((a) => a.project).sort()).toEqual(["p", "q"]);
    expect(cardDraft("p", "t-3")).toBe("zqxv p");
  });

  it("keeps in this window what was saved before, and seeing or handling it still works", async () => {
    fill("p");
    await listed({ id: "p", moved: true });
    expect(readTaskNews()).toMatchObject([{ project: "p", id: "t-1", title: "zqxv p" }]);
    expect(cardDraft("p", "t-3")).toBe("zqxv p");
    setAskHandled({ project: "p", id: "t-2" }, true, 5);
    expect(keptAsks()).toMatchObject([{ id: "t-2", handled: 5 }]);
    expect(seenTaskNews([{ project: "p", id: "t-1" }])).toBe(true);
    expect(readTaskNews()).toEqual([]);
    expect(found()).toEqual([]);
  });

  it("has it all saved again once the list says it hasn't", async () => {
    fill("p");
    fill("q");
    const before = found().filter((f) => !f.includes("boardSync"));
    await listed({ id: "p", moved: true }, { id: "q", moved: false });
    expect(found().filter((f) => f.endsWith(" p"))).toEqual([]);
    await listed({ id: "p", moved: false }, { id: "q", moved: false });
    expect(found().filter((f) => !f.includes("boardSync")).sort()).toEqual(before.sort());
  });

  it("stays cleared, with nothing new saved, when its disk then goes away", async () => {
    fill("p");
    await listed({ id: "p", moved: true });
    await listed({ id: "p", moved: null });
    news("q", "t-1");
    fill("p");
    expect(found()).toEqual(["yoke.inbox.tasks q"]);
  });

  it("counts as moved until the list says it isn't", async () => {
    await listed({ id: "p", moved: true });
    await listed({ id: "p" });
    await listed();
    news("p", "t-1");
    expect(found()).toEqual([]);
    await listed({ id: "p", moved: false });
    news("p", "t-5");
    expect(found()).toEqual(["yoke.inbox.tasks p", "yoke.inbox.tasks p"]);
  });
});

describe("a project nobody can say has moved, its disk being away", () => {
  const saved = (key: string) => localStorage.getItem(key) ?? "";

  it("keeps what was saved before, for after a restart, and saves nothing new", async () => {
    fill("p");
    const before = found();
    await listed({ id: "p", moved: null });
    expect(found()).toEqual(before);
    news("p", "t-5");
    keepAsks("p", [...keptAsks(), { project: "p", id: "t-6", title: "zqxv p", prs: [] }]);
    setAskHandled({ project: "p", id: "t-2" }, true, 5);
    keepCardDraft("p", "t-7", "zqxv p");
    keepCardDraft("p", "t-3", "zqxv p, and more");
    saveLastSync("p", { at: 2, words: "zqxv p", failed: false });
    expect(found()).toEqual(before);
    expect(saved("yoke.card-drafts.p")).toBe('{"t-3":"zqxv p"}');
    // This window has the new ones, each once.
    expect(readTaskNews().map((n) => n.id).sort()).toEqual(["t-1", "t-5"]);
    expect(keptAsks().map((a) => [a.id, a.handled])).toEqual([["t-2", 5], ["t-6", undefined]]);
    expect(cardDraft("p", "t-3")).toBe("zqxv p, and more");
    // Back, it never moved.
    await listed({ id: "p", moved: false });
    expect(JSON.parse(saved("yoke.card-drafts.p"))).toEqual({ "t-3": "zqxv p, and more", "t-7": "zqxv p" });
    expect(saved("yoke.inbox.tasks")).toContain("t-5");
    expect(saved("yoke.inbox.mergeAsks")).toContain("t-6");
  });

  it("still drops what the person cleared or handled", async () => {
    fill("p");
    await listed({ id: "p", moved: null });
    keepCardDraft("p", "t-3", "");
    seenTaskNews([{ project: "p", id: "t-1" }]);
    keepAsks("p", []);
    expect(found()).toEqual(["yoke.boardSync p"]);
  });

  it("is cleared once it is known to have moved", async () => {
    fill("p");
    await listed({ id: "p", moved: null });
    await listed({ id: "p", moved: true });
    expect(found()).toEqual([]);
  });
});

describe("a project joined from its server", () => {
  it("leaves none either, and one joined on someone's Mac is kept as before", () => {
    const joined = (room: string, server?: object) => becomeGuest({ room, member: "m", server, host: { name: "Ann" } } as unknown as GuestView);
    fill("p");
    fill("q");
    joined("p", { requests: {}, mine: true, people: [], at: "yoke.is" });
    joined("q");
    expect(new Set(found().map((f) => f.split(" ")[1]))).toEqual(new Set(["q"]));
    state.joined = [];
  });
});

/** Kept out of storage for a moved project, as shown above. */
const HELD = ["yoke.boardSync.", "yoke.card-drafts.", "yoke.inbox.mergeAsks", "yoke.inbox.tasks"];

/** What else the window saves, none of it a project's words. */
const NO_WORDS: Record<string, string> = {
  "yoke.agents-open": "agents' names",
  "yoke.agents-view": "a choice of view",
  "yoke.autoRetire": "a setting",
  "yoke.autoRetire.projects": "project ids",
  "yoke.autonomy-review.shown": "that it was shown",
  "yoke.board.facets.": "sizes, priorities and risks",
  "yoke.board.kinds.": "kinds of task",
  "yoke.board.stale.": "a choice of view",
  "yoke.build": "a build's number",
  "yoke.cameraBubble": "a place on the screen",
  "yoke.dismissed-banners": "Yoke's own notices, with names and errors",
  "yoke.dismissed-limit-move": "an agent's move, by its ids",
  "yoke.drag-capture": "a setting",
  "yoke.guest.shutOutNote": "why a project was left, and its name",
  "yoke.inbox.filter": "project ids and priorities",
  "yoke.inbox.read": "message ids",
  "yoke.inbox.shipped": "times, by project and task ids",
  "yoke.kept": "agents' names",
  "yoke.kept.unsent": "that it is unsent",
  "yoke.library.view": "a choice of view",
  "yoke.live-stream.visibility.chosen": "a choice",
  "yoke.mentionsOpened": "message ids",
  "yoke.needs.open": "sections left open, by task id",
  "yoke.oneKey": "a setting",
  "yoke.panes.": "widths",
  "yoke.pkce": "a sign-in under way",
  "yoke.polls": "times",
  "yoke.refresh": "a browser's sign-in",
  "yoke.remote-last-seen": "times",
  "yoke.report.email": "the person's address",
  "yoke.secret-share.hide": "a choice",
  "yoke.secret-share.visibility.chosen": "a choice",
  "yoke.send-key": "a setting",
  "yoke.settings-drafts": "words typed in Settings, which are for every project",
  "yoke.setupPending": "that setup isn't done",
  "yoke.severalChannels.": "that there were several",
  "yoke.shared": "project ids",
  "yoke.side-panel.": "a width",
  "yoke.sub": "a browser's account id",
  "yoke.support-dm.read": "message ids",
  "yoke.support-tickets.read": "message ids, by ticket number",
  "yoke.task-asks.": "times, by task id",
  "yoke.task-panel-width.": "a width",
  "yoke.theme": "a setting",
  "yoke.threads-followed.": "message ids, by person's id",
  "yoke.threads-list": "a choice of view",
  "yoke.threads-pinned.": "message ids",
  "yoke.threads-read.": "times, by message id",
  "yoke.told.": "a time",
  "yoke.update.auto-restart": "a setting",
  "yoke.view": "a choice of view",
  "yoke.voice.autoSend": "a setting",
  "yoke.voice.mode": "a setting",
  "yoke.voice.replyMuted": "a setting",
  "yoke.voice.talkKey": "a setting",
  "yoke.web.arrived": "a browser's sign-in",
  "yoke.web.createAfterSignIn": "a time",
  "yoke.web.live": "a link opened in a browser",
  "yoke.web.pendingInvite": "an invite opened in a browser",
  "yoke.web.pendingLink": "a link opened in a browser",
  "yoke.web.pendingSharedItem": "a link opened in a browser",
  "yoke.web.project": "a project's id",
  "yoke.web.signedOutAt": "a time",
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.ts$/.test(e.name) && !/\.(test|d)\.ts$/.test(e.name) ? [path] : [];
  });
}

/** The names `source` saves under, as it writes them. */
const keysIn = (source: string) => [...source.matchAll(/["'`](yoke\.(?!is\b)[\w.-]+)/g)].map((m) => m[1]);

/** Those of `keys` that nobody has said about whether they hold a project's words. */
/** Listed above before the code that saves them is here. */
const COMING = ["yoke.web.live"];
const unlisted = (keys: string[]) => [...new Set(keys)].filter((k) => !HELD.includes(k) && !Object.hasOwn(NO_WORDS, k)).sort();

describe("every name the window saves under", () => {
  const all = sources("src").map((path) => ({ path, text: readFileSync(path, "utf8") }));

  it("is listed here: add a new one to NO_WORDS, or keep it out of storage for a moved project", () => {
    const keys = all.flatMap(({ text }) => keysIn(text));
    expect(unlisted(keys)).toEqual([]);
    // One that is gone from the code goes from the lists too.
    expect([...HELD, ...Object.keys(NO_WORDS)].filter((k) => !keys.includes(k) && !COMING.includes(k))).toEqual([]);
  });

  it("fails on a new one", () => {
    expect(unlisted(keysIn('const KEY = "yoke.task-notes."; localStorage.setItem(KEY + p, words);'))).toEqual(["yoke.task-notes."]);
  });

  it("starts with yoke., where it is saved or where the name comes from", () => {
    const bare = all.filter(({ text }) => /\.setItem\(/.test(text) && !keysIn(text).length).map(({ path }) => path);
    // These save under names from toldKey.ts, reportProblem.ts and voice/controller.ts.
    expect(bare.sort()).toEqual(["src/arciTell.ts", "src/components/helpCard.ts", "src/voice/composer.ts"]);
  });
});
