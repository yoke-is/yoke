import { describe, expect, it } from "vitest";
import { foldLabel, foldPosts, foldReplies, postFolds, routine } from "./chatFoldLogic";
import { turns, type ChatEvent, type ReplyPart } from "./thread";

const progress = (text: string, n = 0): ReplyPart => ({ key: `reply|t|t.${n}.md`, at: n, text, isFinal: false });
const picture = (caption: string) => `![${caption}](data:image/png;base64,iVBORw0KGgo=)`;
const final = (text: string, n = 9): ReplyPart => ({ key: `reply|t|t.md`, at: n, text, isFinal: true });

describe("routine", () => {
  it("folds plain progress updates", () => {
    expect(routine(progress("Reading the onboarding copy."))).toBe(true);
    expect(routine(progress("Drafted the first section; moving on to pricing."))).toBe(true);
    expect(routine(progress("Picked which sections to rewrite first."))).toBe(true);
  });

  it("never folds a final answer, a status line or a reviewer's edit", () => {
    expect(routine(final("Done: the page is live."))).toBe(false);
    expect(routine({ ...progress("Picked up."), note: true })).toBe(false);
    expect(routine({ ...progress("Reading it."), review: { note: "tone", original: "Reading" } })).toBe(false);
  });

  it("never folds the front line's first word on a message", () => {
    expect(routine({ ...progress("Passing it to a researcher."), front: true })).toBe(false);
  });

  it("never folds a question, a mention, a blocker or an approval", () => {
    expect(routine(progress("Should the pricing page say monthly or yearly?"))).toBe(false);
    expect(routine(progress("Asked @Priya for the logo files."))).toBe(false);
    expect(routine(progress("Blocked on the staging password."))).toBe(false);
    expect(routine(progress("This needs your approval before I merge."))).toBe(false);
    expect(routine(progress("The build failed twice."))).toBe(false);
  });

  it("never folds an ask put without a question mark, or a word about failing in any form", () => {
    for (const text of ["Please confirm the domain.", "Let me know which one.", "Could you send the logo.", "Waiting on Priya for the copy.", "I can\u2019t reach staging.", "Two tests are failing.", "The deploy crashed.", "Seeing errors in the log.", "Not sure whether to keep the old page."])
      expect(routine(progress(text)), text).toBe(false);
  });

  for (const text of [
    "Warning: this will cost about $40 a month.",
    "You must restart Yoke.",
    "Authorize Yoke in the browser window I opened.",
    "Choose A or B and I\u2019ll carry on.",
    "Reply yes to go ahead.",
    "The key has expired.",
    "You should back up the folder first.",
    "Be careful with the old link.",
    "Changing the domain risks losing mail.",
    "Pick a plan and I\u2019ll set it up.",
    "Billing is paused.",
    "Access was denied.",
    "Turn on notifications in Settings.",
    "The trial is expiring.",
    "Billing will pause on Friday.",
    "The server denies my key.",
    "Do not delete the old folder.",
    "Don\u2019t close the window while it syncs.",
    "This will cost $40 a month.",
    "It\u2019ll cost $40 a month.",
    "The server is denying my key.",
  ])
    it(`never folds a warning or an ask in plain words: ${text}`, () => {
      expect(routine(progress(text))).toBe(false);
    });

  it("never folds an update whose picture is captioned as an option", () => {
    for (const caption of ["Option A", "B: Dark header", "(C) Wide"]) expect(routine(progress(`Two looks so far.\n\n${picture(caption)}`)), caption).toBe(false);
  });

  it("folds one whose picture is no option, or that only quotes or shows the code of one", () => {
    for (const text of [picture("The pricing page"), picture("Option A vs Option B"), picture(""), `> ${picture("Option A")}`, `\`\`\`\n${picture("Option A")}\n\`\`\``, "Drew Option A."])
      expect(routine(progress(text)), text).toBe(true);
  });

  it("never folds a line Yoke marked for the person", () => {
    expect(routine(progress("<!-- yoke:needs-answer -->\nPick one."))).toBe(false);
    expect(routine(progress("<!-- yoke:urgent -->\nThe site is down."))).toBe(false);
    expect(routine(progress("<!-- yoke:quiet -->\nStill reading."))).toBe(false);
  });
});

describe("foldReplies", () => {
  it("folds a run of updates and leaves the answer below it", () => {
    const replies = [progress("Reading.", 0), progress("Writing.", 1), progress("Checking.", 2), final("Done.", 3)];
    expect(foldReplies(replies)).toEqual([{ kind: "fold", at: [0, 1, 2] }, { kind: "reply", at: 3 }]);
  });

  it("keeps the latest status in view while the work runs", () => {
    const replies = [progress("Reading.", 0), progress("Writing.", 1), progress("Checking.", 2)];
    expect(foldReplies(replies)).toEqual([{ kind: "fold", at: [0, 1] }, { kind: "reply", at: 2 }]);
  });

  it("folds even a lone update once the answer is in, and draws it as it is until then", () => {
    expect(foldReplies([progress("Reading.", 0), final("Done.", 1)])).toEqual([{ kind: "fold", at: [0] }, { kind: "reply", at: 1 }]);
    expect(foldReplies([progress("Reading.", 0)])).toEqual([{ kind: "reply", at: 0 }]);
    expect(foldReplies([progress("Reading.", 0), progress("Writing.", 1)])).toEqual([{ kind: "reply", at: 0 }, { kind: "reply", at: 1 }]);
  });

  it("leaves option pictures in view once the answer is in, and folds the other updates", () => {
    const replies = [progress("Reading.", 0), progress(picture("Option A"), 1), progress(picture("Option B"), 2), progress("Checking.", 3), final("Which do you prefer?", 4)];
    expect(foldReplies(replies)).toEqual([{ kind: "fold", at: [0] }, { kind: "reply", at: 1 }, { kind: "reply", at: 2 }, { kind: "fold", at: [3] }, { kind: "reply", at: 4 }]);
  });

  it("leaves a question among the updates in view, folding the runs either side of it apart", () => {
    const replies = [progress("Reading.", 0), progress("Writing.", 1), progress("Monthly or yearly?", 2), progress("Checking.", 3), progress("Polishing.", 4), final("Done.", 5)];
    expect(foldReplies(replies)).toEqual([
      { kind: "fold", at: [0, 1] },
      { kind: "reply", at: 2 },
      { kind: "fold", at: [3, 4] },
      { kind: "reply", at: 5 },
    ]);
  });

  it("does not fold across a status line", () => {
    const replies = [progress("Reading.", 0), { ...progress("Picked up.", 1), note: true }, progress("Writing.", 2), final("Done.", 3)];
    expect(foldReplies(replies)).toEqual([{ kind: "fold", at: [0] }, { kind: "reply", at: 1 }, { kind: "fold", at: [2] }, { kind: "reply", at: 3 }]);
  });

  it("keeps a failure in view that came after the answer", () => {
    expect(foldReplies([progress("The deploy failed after all.", 5), final("Deployed.", 1)])).toEqual([{ kind: "reply", at: 0 }, { kind: "reply", at: 1 }]);
  });

  it("does not take a bot's status line for the answer", () => {
    expect(foldReplies([progress("Reading.", 0), { ...final("Sent.", 1), note: true }])).toEqual([{ kind: "reply", at: 0 }, { kind: "reply", at: 1 }]);
  });
});

describe("an update an answer replaces", () => {
  it("is no line Yoke marked", () => {
    for (const text of ["_Reviewer objected: claims the tests passed without output_\n\n<!-- yoke:reviews t.1.md -->", "_Reviewer objected: claims the tests passed without output_\n\nThe tests passed.", "<!-- yoke:quiet -->\nFinish the store listing.\n\n_Added to your Hands list._\n\n<!-- yoke:reviews t.1.md -->"])
      expect(routine(progress(text)), text).toBe(false);
  });

  it("is never an answer, a status line, or an update that may still ask something of the person", () => {
    expect(routine(final("Done."))).toBe(false);
    expect(routine({ ...progress("Picked up."), note: true })).toBe(false);
    for (const text of ["Monthly or yearly?", "Asked @Priya for the logo files.", "Blocked on the staging password.", "This needs your approval before I merge.", "I need you to sign in.", "Please confirm the domain.", "Waiting on Priya for the copy.", "**Monthly or yearly?**", "You\u2019ll need to restart Yoke.", "I\u2019ll need the API key to finish.", "Tell me whether to ship it.", "The decision is yours: monthly or yearly.", "<!-- yoke:needs-answer -->\nPick one.", "<!-- yoke:urgent -->\nThe site is down.", "<!-- yoke:quiet -->\n<!-- yoke:urgent -->\nThe site is down."])
      expect(routine(progress(text)), text).toBe(false);
  });
});

describe("a thread's answers and updates", () => {
  const sent = (id: string, at: number) => ({ type: "sent", id, at, text: `Ask ${id}`, to: "p", label: "AD" });
  const update = (id: string, n: number, at: number) => ({ type: "reply", id, at, file: `${id}.${n}.md`, seq: n, is_final: false, text: "Looking into it." });
  const answer = (id: string, at: number) => ({ type: "reply", id, at, file: `${id}.md`, seq: null, is_final: true, text: `Answer ${id}` });
  const drawn = (events: unknown[]) => Object.fromEntries(turns(events as ChatEvent[]).map((t) => [t.id, foldReplies(t.replies).map((p) => (p.kind === "fold" ? `fold ${p.at.join()}` : t.replies[p.at].text))]));

  it("fold only under their own message, whatever order the events come in, and again on a replay", () => {
    const inOrder = [sent("a", 1), sent("b", 2), update("a", 1, 3), update("b", 1, 4), answer("a", 5)];
    const want = { a: ["fold 0", "Answer a"], b: ["Looking into it."] };
    expect(drawn(inOrder)).toEqual(want);
    // The answer is read before the update written ahead of it.
    expect(drawn([sent("a", 1), sent("b", 2), answer("a", 5), update("b", 1, 4), update("a", 1, 3)])).toEqual(want);
    // An update that comes after the answer doesn't come back into view.
    expect(drawn([...inOrder, update("a", 2, 9)])).toEqual({ a: ["fold 0,1", "Answer a"], b: ["Looking into it."] });
    // A relaunch reads the saved thread again, and a second writer can have recorded a file twice.
    expect(drawn(JSON.parse(JSON.stringify([...inOrder, ...inOrder.slice(2)])))).toEqual(want);
  });
});

describe("foldLabel", () => {
  it("counts the updates and names each sender once", () => {
    expect(foldLabel(["AD", "AD"])).toBe("2 agent updates · AD");
    expect(foldLabel(["AD", "Atlas", "AD"])).toBe("3 agent updates · AD, Atlas");
  });
});

describe("postFolds", () => {
  const folds = (text: string, settled = false) => postFolds(final(text), settled);

  it("folds plain news, whatever words its later lines hold", () => {
    expect(folds("Version 0.1.32 is out.")).toBe(true);
    expect(folds("Version 0.1.32 is out.\n\nIt fixes the error that made sign-in fail.")).toBe(true);
  });

  it("folds what its agent marked quiet, unless a reviewer objected", () => {
    expect(folds("<!-- yoke:quiet -->\nThree checks failed and passed again.")).toBe(true);
    expect(folds("<!-- yoke:quiet -->\n_Reviewer objected: the price is wrong_")).toBe(false);
    // Quiet is its agent's word that nobody needs to see it, whoever it names.
    expect(folds("<!-- yoke:quiet -->\nHanded the logo to @Priya.")).toBe(true);
  });

  it("keeps what has something to press, also once quiet or settled: a picture offered as an option, a time to add to a calendar, a decision to change", () => {
    for (const post of [`Two looks so far.\n\n${picture("Option A")}`, "Talk again on Wednesday.\n\n<!-- yoke:meet start=2026-12-30T15:00 zone=America/Los_Angeles minutes=30 Talk again -->", "Unblocked task-ab12: I decided to keep the old logo."])
      for (const [mark, settled] of [["", false], ["<!-- yoke:quiet -->\n", false], ["<!-- yoke:needs-answer -->\n", true]] as const) expect(folds(mark + post, settled), mark + post).toBe(false);
    expect(folds(`Version 0.1.32 is out.\n\n${picture("The pricing page")}`)).toBe(true);
  });

  it("folds a question only once it is settled", () => {
    const ask = "<!-- yoke:needs-answer -->\nMonthly or yearly pricing?";
    expect(folds(ask)).toBe(false);
    expect(folds(ask, true)).toBe(true);
  });

  it("keeps what is urgent, asks, @-mentions someone or opens with trouble", () => {
    for (const text of ["<!-- yoke:urgent -->\nThe site is down.", "The page is up.\n\nShall I share it?", "The page is up, @Priya.", "The page is up.\n\nAll I need from you is a logo.", "The page is up.\n\nOnly you can add the domain.", "The deploy failed.\n\nI put the old one back.", "\nBlocked on the staging key.", "\u4ed6\u306e\u6848\u3082\u898b\u307e\u3059\u304b\uff1f\u3069\u3046\u305e", "The release is built.\n\nPlease look it over before Friday.", "The release is built.\n\nIt goes out on your approval.", "The page is ready.\n\nI need your review before it goes out.", "The page is ready.\n\nThis needs your sign-off.", "The page is ready.\n\nIt ships on your go ahead.", "The page is ready.\n\nIt ships on your sign off.", "The page is ready.\n\nI need your feedback.", "The page is ready.\n\nWaiting on your list.", "The page is ready.\n\nAwaiting your feedback."]) expect(folds(text), text).toBe(false);
  });
});

describe("foldPosts", () => {
  /** Lowercase: a post that folds; uppercase: one that stays; a dot: anything else. */
  const cut = (rows: string) => foldPosts([...rows], (r) => (r === "." ? undefined : r === r.toLowerCase())).map((x) => (Array.isArray(x) ? `(${x.join("")})` : x)).join("");

  it("folds the posts before the newest of each run", () => {
    expect(cut("abc.d.ef")).toBe("(ab)c.d.(e)f");
  });

  it("keeps one that stays in its place, between the folds around it", () => {
    expect(cut("abCde")).toBe("(ab)C(d)e");
    expect(cut("abC")).toBe("(ab)C");
  });

  it("leaves a thread with no posts alone", () => {
    expect(cut("..")).toBe("..");
    expect(cut("")).toBe("");
  });
});
