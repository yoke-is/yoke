import { describe, expect, it } from "vitest";
import { foldLabel, foldReplies, routine } from "./chatFoldLogic";
import type { ReplyPart } from "./thread";

const progress = (text: string, n = 0): ReplyPart => ({ key: `reply|t|t.${n}.md`, at: n, text, isFinal: false });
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

  it("draws a lone update as it is", () => {
    expect(foldReplies([progress("Reading.", 0), final("Done.", 1)])).toEqual([{ kind: "reply", at: 0 }, { kind: "reply", at: 1 }]);
    expect(foldReplies([progress("Reading.", 0), progress("Writing.", 1)])).toEqual([{ kind: "reply", at: 0 }, { kind: "reply", at: 1 }]);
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
    expect(foldReplies(replies)).toEqual([{ kind: "reply", at: 0 }, { kind: "reply", at: 1 }, { kind: "reply", at: 2 }, { kind: "reply", at: 3 }]);
  });
});

describe("foldLabel", () => {
  it("counts the updates and names each sender once", () => {
    expect(foldLabel(["AD", "AD"])).toBe("2 agent updates · AD");
    expect(foldLabel(["AD", "Atlas", "AD"])).toBe("3 agent updates · AD, Atlas");
  });
});
