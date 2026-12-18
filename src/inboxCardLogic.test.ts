import { expect, it } from "vitest";
import { approvalMessage, askCard, taskCard, mergePr } from "./inboxCardLogic";
import { NEEDS_ANSWER_MARKER } from "./thread";

it("reads labelled lines of an agent's question as its why and recommendation", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nShall I merge the release PR now?\nWhy: the queue closes at 5pm and two fixes ride on it.\nRecommendation: merge now; it's reversible with a revert.`);
  expect(card).toEqual({
    needs: "Shall I merge the release PR now?",
    why: "the queue closes at 5pm and two fixes ride on it.",
    recommend: "merge now; it's reversible with a revert.",
    approve: true,
    recommended: true,
  });
});

it("finds the question, the sentence before it and a recommending sentence in plain prose", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nThe deploy key expired overnight. Which account should own the new one? I recommend the team account, so it outlives anyone leaving.`);
  expect(card.needs).toBe("Which account should own the new one?");
  expect(card.why).toBe("The deploy key expired overnight.");
  expect(card.recommend).toBe("I recommend the team account, so it outlives anyone leaving.");
  expect(card.approve).toBe(true);
});

it("keeps versions, files and addresses whole inside a sentence", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nThe build of config.json on example.com failed. Shall I deploy v1.2 today?`);
  expect(card.needs).toBe("Shall I deploy v1.2 today?");
  expect(card.why).toBe("The build of config.json on example.com failed.");
});

it("doesn't repeat a lone recommendation as what's needed", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nI recommend we pause the release.`);
  expect(card.recommend).toBe("I recommend we pause the release.");
  expect(card.needs).toBe("An answer from you.");
});

it("offers no Approve for an open question without a recommendation", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nWhat should the new project be called?`);
  expect(card.approve).toBe(false);
  expect(card.recommend).toMatch(/No recommendation/);
  expect(card.why).toMatch(/can't go on/);
});

it("builds a blocked task's card from its Unblock plan", () => {
  expect(taskCard(null)).toBeNull();
  expect(taskCard({ blocked: true, why: "needs you", how: "Approve merging the PR.", blockers: [], approve: true, blocker: "Merges at very high risk wait for you.", proposal: "Merge it after CI." }))
    .toEqual({ needs: "Approve merging the PR.", why: "Merges at very high risk wait for you.", recommend: "Merge it after CI.", approve: true, recommended: true });
  expect(taskCard({ blocked: true, why: "waits on task-1", how: "Finish task-1.", blockers: ["yoke-1"], approve: false }))
    .toEqual({ needs: "Finish task-1.", why: "waits on task-1", recommend: "Discuss it with the project lead.", approve: false, recommended: false });
});

it("approves to the agent that asked, or to the Concierge, naming the recommendation approved", () => {
  const choice = askCard(`${NEEDS_ANSWER_MARKER}\nWhich account should own the key? I recommend the team account.`);
  expect(approvalMessage("vale", choice)).toBe('@vale Approved your recommendation: "I recommend the team account". Go ahead.');
  const against = askCard(`${NEEDS_ANSWER_MARKER}\nShall I merge?\nRecommendation: I recommend against merging until @fern reviews`);
  expect(approvalMessage(undefined, against)).toBe('Approved your recommendation: "I recommend against merging until fern reviews". Go ahead.');
  const quoted = askCard(`${NEEDS_ANSWER_MARKER}\nShall I?\nRecommendation: use "strict" mode and mail ops@example.com`);
  expect(approvalMessage(undefined, quoted)).toBe(`Approved your recommendation: "use 'strict' mode and mail ops@example.com". Go ahead.`);
  const cc = askCard(`${NEEDS_ANSWER_MARKER}\nShall I?\nRecommendation: ask them (cc:@fern), then reply "@iris first"`);
  expect(approvalMessage(undefined, cc)).toBe(`Approved your recommendation: "ask them (cc:fern), then reply 'iris first'". Go ahead.`);
  const odd = askCard(`${NEEDS_ANSWER_MARKER}\nShall I?\nRecommendation: ask Fern.@fern, @@iris and @Åsa; mail café@example.com`);
  expect(approvalMessage(undefined, odd)).toBe(`Approved your recommendation: "ask Fern.fern, iris and Åsa; mail café@example.com". Go ahead.`);
  const yesNo = askCard(`${NEEDS_ANSWER_MARKER}\nShall I merge now?`);
  expect(yesNo.approve).toBe(true);
  expect(approvalMessage(undefined, yesNo)).toBe("Approved. Go ahead.");
});

it("offers no Approve for a morning brief of several numbered asks", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nGood morning. Two things need you today.\n\n1. **Cloudflare plan:** the staging relay hit its free quota. Move the account to Workers Paid at $5/month? I recommend yes.\n2. **Release:** v0.4 is ready. Publish it today?`);
  expect(card.approve).toBe(false);
  expect(card.recommended).toBe(false);
  expect(card.needs).not.toMatch(/Good morning/);
  expect(card.needs).toMatch(/More than one answer/);
});

it("offers no Approve for lettered options, shown as pictures the card leaves out", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nWhich hero should the site use?\nA) Calm\n![A](a.png)\nB) Bold\n![B](b.png)\nI recommend B.`);
  expect(card.approve).toBe(false);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nWhich banner?\n**A:** a thin bar\n**B:** a card\nI recommend B.`).approve).toBe(false);
  const pictured = askCard(`${NEEDS_ANSWER_MARKER}\nShall I ship it? Here is the plan: ![plan](p.png)`);
  expect(pictured.approve).toBe(false);
  expect(pictured.needs).toBe("Shall I ship it? It has a picture the card can't show. Discuss it to see it.");
});

it("reads a time or a version at the start of a line as prose, not a list", () => {
  expect(askCard(`${NEEDS_ANSWER_MARKER}\n10:30 window, ok to deploy?`).approve).toBe(true);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\n2.0 is ready, shall I publish?`).approve).toBe(true);
});

it("offers no Approve when two sentences recommend, as either may be the one meant", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nShall I merge? I recommend yes. Recommended because it's cheaper.`);
  expect(card.approve).toBe(false);
  expect(card.needs).toBe("Shall I merge?");
  expect(card.recommend).toBe("More than one recommendation. Discuss it to pick one.");
  expect(card.recommended).toBe(false);
});

it("offers no Approve when the message asks two questions", () => {
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nShall I merge now? And shall I deploy after?`).approve).toBe(false);
});

it("quotes a recommendation without its markdown", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nWhich one?\n**I recommend the _team_ account:** it outlives \`anyone\` in __init__.py.`);
  expect(approvalMessage(undefined, card)).toBe(`Approved your recommendation: "I recommend the _team_ account: it outlives anyone in __init__.py". Go ahead.`);
});

it("offers no Approve for questions marked ❓ Q1 to Q4, whose lines don't end in a question mark", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nLove it. Four questions, each with my recommendation.\n\n❓ **Q1 - Visibility default:** anyone with the link\n➡️ Yes.\n❓ **Q2 - Expiry:** none\n➡️ Yes.\n**Q3 - Revoke:** from the Share dialog\n➡️ Yes.\n**Q4 - Epics too:** yes\n➡️ Yes.`);
  expect(card.approve).toBe(false);
  expect(card.needs).toMatch(/More than one answer/);
});

it("offers no Approve when what's needed isn't a question, or the recommendation names nothing", () => {
  const spend = askCard(`${NEEDS_ANSWER_MARKER}\nThe build Mac is out of disk. Buy the $3,699 Mac Studio now, up to about $29,600 for the rack later?\nThis is my recommendation.`);
  expect(spend.needs).toMatch(/\?$/);
  expect(spend.approve).toBe(false);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nShall I buy it? I recommend yes.`).approve).toBe(false);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\n**Which email will you sign in with?** I'll send the invite there. That's my recommendation.`).approve).toBe(false);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\n**Should your iPhone stay paired after a reinstall?**\n- **A, keep it paired:** no re-scan.\n- **B, forget it (recommended):** scan once.`).approve).toBe(false);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nClearing the caches on the iMac frees 40 GB. I recommend clearing them tonight.`).approve).toBe(false);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nShall I clear the iMac's caches? I recommend clearing them tonight.`).approve).toBe(true);
});

it("counts a bold question as a question", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nI've filed the blog.\n\n**What should the first post be?** Tell me which.\n\n**One more yes or no:** the header needs a Blog link. Shall I add it?`);
  expect(card.approve).toBe(false);
  expect(card.needs).toMatch(/More than one answer/);
});

it("reads ordinary lines as prose, quoted questions as questions, and globs whole", () => {
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nQ3 revenue is flat. Shall I cut the plan? I recommend cutting it to the team tier.`).approve).toBe(true);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nI, for one, would ship. Shall I ship it? I recommend shipping tonight.`).approve).toBe(true);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nThe flag is ready (shall I turn it on?) I recommend turning it on for staff.`).approve).toBe(true);
  const glob = askCard(`${NEEDS_ANSWER_MARKER}\nShall I lint src/**/*.ts too? I recommend linting every file.`);
  expect(glob.needs).toBe("Shall I lint src/**/*.ts too?");
  expect(glob.approve).toBe(true);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nShall I lint src/**/*.ts and lib/**/*.ts? I recommend linting both.`).needs).toBe("Shall I lint src/**/*.ts and lib/**/*.ts?");
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nHe asked "**Shall I ship it?**" I recommend shipping tonight.`).approve).toBe(true);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\na, b and c are fine. Shall I ship it? I recommend shipping tonight.`).approve).toBe(true);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\nWhich banner?\n__A, a thin bar__\n__B, a card__`).needs).toMatch(/More than one answer/);
});

it("names no recommendation when the agent's names nothing", () => {
  for (const vague of ["I recommend approving.", "I recommend going ahead.", "This is my recommendation.", "I recommend approval.", "I recommend we approve it.", "I recommend yes please.", "\nRecommendation: yes"]) {
    const card = askCard(`${NEEDS_ANSWER_MARKER}\nShall I buy it? ${vague}`);
    expect(card.approve).toBe(false);
    expect(card.recommended).toBe(false);
    expect(card.recommend).toMatch(/No recommendation was given/);
  }
});

it("finds the pull request a merge approval names, only when it speaks of merging", () => {
  const card = (needs: string) => ({ needs, why: "", recommend: "", approve: true, recommended: false });
  expect(mergePr(card("Approve merging PR #1072."))).toEqual({ repo: null, number: 1072 });
  expect(mergePr(card("Approve merging yoke-is/yoke-site#12 after CI."))).toEqual({ repo: "yoke-is/yoke-site", number: 12 });
  expect(mergePr(card("Approve merging the release PR."))).toBeNull();
  expect(mergePr(card("Approve asking for microphone access, see #12."))).toBeNull();
  expect(mergePr(card("Approve merging the release after #12 lands."))).toBe("unclear");
  expect(mergePr(card("Approve merging the fix PR #12."))).toEqual({ repo: null, number: 12 });
  expect(mergePr(card("Merge: #12 once CI passes."))).toEqual({ repo: null, number: 12 });
  expect(mergePr(card("After #5 was merged, approve merging PR #6."))).toEqual({ repo: null, number: 6 });
  expect(mergePr(card("PR #5 was merged earlier; approve the release."))).toBeNull();
  expect(mergePr(card("Approve release, PR #12 is mergeable."))).toBeNull();
  expect(mergePr(card("Approve the merger announcement, see #12."))).toBeNull();
  expect(mergePr(card("Merge the open fix PR #12."))).toEqual({ repo: null, number: 12 });
  expect(mergePr(card("Merge the new open fix PR #12."))).toBe("unclear");
  expect(mergePr(card("Approve merging #12 and #13 together."))).toBe("unclear");
  expect(mergePr(card("Approve merging #12, then #13."))).toBe("unclear");
  expect(mergePr(card("Approve merging PR #30 once #12 lands."))).toEqual({ repo: null, number: 30 });
  expect(mergePr(card("Merge #12 (fixes #11)."))).toEqual({ repo: null, number: 12 });
  expect(mergePr(card("Merge PR #49, which supersedes #48."))).toEqual({ repo: null, number: 49 });
  expect(mergePr(card("Approve merging PR #12\n- also blocks #11"))).toEqual({ repo: null, number: 12 });
  expect(mergePr(card("Merge o/r#12 and O/R#12."))).toEqual({ repo: "o/r", number: 12 });
  expect(mergePr(card("Approve; the merge request for #12 is open."))).toBeNull();
  expect(mergePr(card("Approve merging #12. It replaces #11."))).toEqual({ repo: null, number: 12 });
  expect(mergePr({ needs: "Approve merging PR #12.", why: "", recommend: "Then merge #13.", approve: true, recommended: false })).toBe("unclear");
  expect(mergePr({ needs: "Approve merging PR #49.", why: "", recommend: "Merge PR #49 once CI is green.", approve: true, recommended: false })).toEqual({ repo: null, number: 49 });
  expect(mergePr(card("Approve: Hazel merges #12."))).toEqual({ repo: null, number: 12 });
  expect(mergePr(card("Approve queueing #12 in the merge queue."))).toBeNull();
  expect(mergePr(card("Approve deploy; the merge commit of #5 is live."))).toBeNull();
  expect(mergePr(card("After #12 lands, approve merging PR #30."))).toEqual({ repo: null, number: 30 });
  expect(mergePr({ needs: "Approve it.", why: "#12 broke the build.", recommend: "Merge https://github.com/o/r/pull/31 after CI.", approve: true, recommended: false }))
    .toEqual({ repo: "o/r", number: 31 });
});
