import { describe, expect, it } from "vitest";
import type { Project } from "./logic";
import { addressedCook, ANSWER_WINDOW_MS, answeredCook, HOST, routes, turns, type ChatEvent } from "./thread";

const yoke: Project = { id: "Y", name: "Yoke", folder: "/y", kitchen: { host: "local", name: "yoke" }, chief: "AD" };
const imac: Project = { id: "I", name: "Pool House iMac", folder: "/i", kitchen: { host: "imac", name: "k" }, chief: "AP" };
const all = [yoke, imac];
const otter = { name: "otter", label: "Otter" };
const cooks = (p: Project) => (p.id === "Y" ? [otter, { name: "birch", label: "Birch" }] : [{ name: "hatch", label: "Hatch" }]);
const toOtter = (text: string) => [{ kind: "cook", project: "Y", cook: "otter", label: "Otter", body: text }];
const concierge = [{ kind: "kitchen", project: "Y", label: "AD" }];

describe("routes by plain name", () => {
  it.each([
    "otter, can you look at the login bug?",
    "Otter: the build is red again",
    "Hey otter, are you free?",
    "otter can you rerun CI",
    "otter please take the next task",
    "Can you check the failing test, otter?",
    "thanks, Otter",
    "**otter, can you look at it**",
    "**otter**, can you look",
    "**Otter:** ship it",
    "*Hey otter:* ship ~~it~~",
    "__otter__ can you rerun CI",
    "**Can you check it, otter?**",
  ])("sends %j to the agent it speaks to", (text) => {
    expect(routes(text, yoke, all, undefined, cooks)).toEqual(toOtter(text));
  });

  it.each([
    "ask otter about it",
    "otter's PR looks good",
    "otter did great work today",
    "otter will handle it tomorrow",
    "I think otters, like beavers, build dams",
    "`otter, run this` is the command",
    "- otter: done\n- birch: blocked",
    "* otter: done\n* birch: blocked",
    "ask **otter** about it",
    "> otter, can you look?\nwhat did they mean",
    "hatch, can you look?",
  ])("leaves %j with the Concierge", (text) => {
    expect(routes(text, yoke, all, undefined, cooks)).toEqual(concierge);
  });

  it("lets an @-mention decide when there is one", () => {
    const text = "otter, could you ask @birch?";
    expect(routes(text, yoke, all, undefined, cooks)).toEqual([{ kind: "cook", project: "Y", cook: "birch", label: "Birch", body: text }]);
    expect(routes("otter, ask @AD", yoke, all, undefined, cooks)).toEqual(concierge);
  });

  it("matches a name with other letters in it only whole", () => {
    expect(addressedCook("Zoë, look", [{ name: "zoe", label: "Zoë" }])?.name).toBe("zoe");
    expect(addressedCook("_priv, look", [{ name: "_priv", label: "_priv" }])?.name).toBe("_priv");
    expect(addressedCook("docs_, look", ["docs", "docs_"].map((name) => ({ name, label: name })))?.name).toBe("docs_");
    expect(addressedCook("**docs_:** look", [{ name: "docs_", label: "docs_" }])?.name).toBe("docs_");
    expect(addressedCook("a.b, look", [{ name: "a.b", label: "A.B" }])?.name).toBe("a.b");
    expect(addressedCook("axb, look", [{ name: "a.b", label: "A.B" }])).toBeUndefined();
  });
});

describe("routes an answer to the agent it answers", () => {
  const sent = (id: string, at: number, text: string, cook?: string, author = HOST): ChatEvent =>
    ({ type: "sent", id, at, text, to: "Y", label: cook ? "Otter" : "AD", author, ...(cook ? { cook } : {}) });
  const reply = (id: string, at: number, text: string): ChatEvent => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text });

  it("sends a follow-up to the agent whose question is the newest thing in the thread", () => {
    const thread = turns([sent("m1", 1, "@otter fix the bug", "otter"), reply("m1", 2, "Which branch should I use?")]);
    const answering = answeredCook(thread, "Y", HOST, null, 3);
    expect(answering).toBe("otter");
    expect(routes("main", yoke, all, undefined, cooks, undefined, answering)).toEqual(toOtter("main"));
  });

  it("keeps the Concierge when the agent's reply asks nothing, is older, or answered someone else", () => {
    expect(answeredCook(turns([sent("m1", 1, "@otter fix", "otter"), reply("m1", 2, "Done, PR #12.")]), "Y", HOST, null, 5)).toBeUndefined();
    expect(answeredCook(turns([sent("m1", 1, "@otter fix", "otter"), reply("m1", 2, "Which branch?"), sent("m2", 3, "status?"), reply("m2", 4, "All green.")]), "Y", HOST, null, 5)).toBeUndefined();
    const guest = { role: "guest" as const, id: "g1", name: "Mark" };
    expect(answeredCook(turns([sent("m1", 1, "@otter fix", "otter", guest), reply("m1", 2, "Which branch?")]), "Y", HOST, null, 5)).toBeUndefined();
    expect(routes("main", yoke, all, undefined, cooks, undefined, undefined)).toEqual(concierge);
  });

  it("lets a question go once it is older than the answer window", () => {
    const thread = turns([sent("m1", 1, "@otter fix", "otter"), reply("m1", 2, "Want me to also update the docs?")]);
    expect(answeredCook(thread, "Y", HOST, null, 2 + ANSWER_WINDOW_MS)).toBe("otter");
    expect(answeredCook(thread, "Y", HOST, null, 3 + ANSWER_WINDOW_MS)).toBeUndefined();
  });

  it("follows a chosen Reply to the agent's message, not to the person's own", () => {
    const thread = turns([sent("m1", 1, "@otter fix", "otter"), reply("m1", 2, "Done."), sent("m2", 3, "status?"), reply("m2", 4, "All green.")]);
    expect(answeredCook(thread, "Y", HOST, { id: "m1", source: "reply|m1|m1.md" }, 5)).toBe("otter");
    expect(answeredCook(thread, "Y", HOST, { id: "m1", source: "message|m1" }, 5)).toBeUndefined();
  });

  it("takes a Reply to what the Concierge posted or answered to the Concierge, past another agent's newer question", () => {
    const post = { type: "posted", id: "p1", at: 1, file: "p.md", text: "Ship it?" } as ChatEvent;
    const thread = turns([sent("m0", 0, "status?"), reply("m0", 1, "All green."), post, sent("m1", 2, "@otter fix", "otter"), reply("m1", 3, "Which branch?")]);
    expect(answeredCook(thread, "Y", HOST, null, 5), "with no Reply").toBe("otter");
    expect(answeredCook(thread, "Y", HOST, { id: "p1", source: "posted|p1" }, 5)).toBeUndefined();
    expect(answeredCook(thread, "Y", HOST, { id: "m0", source: "reply|m0|m0.md" }, 5)).toBeUndefined();
  });

  it("drops an answer for an agent that has left the project", () => {
    expect(routes("main", yoke, all, undefined, () => [], undefined, "otter")).toEqual(concierge);
  });
});
