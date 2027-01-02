import { expect, it } from "vitest";
import { approvalMessage, askCard, taskCard, mergeOnly, mergePrs } from "./inboxCardLogic";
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
    .toEqual({ needs: "Finish task-1.", why: "waits on task-1", recommend: "No recommendation was given.", approve: false, recommended: false });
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
  expect(pictured.needs).toBe("Shall I ship it? It has a picture, which the chat shows.");
});

it("reads a time or a version at the start of a line as prose, not a list", () => {
  expect(askCard(`${NEEDS_ANSWER_MARKER}\n10:30 window, ok to deploy?`).approve).toBe(true);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\n2.0 is ready, shall I publish?`).approve).toBe(true);
});

it("offers no Approve when two sentences recommend, as either may be the one meant", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nShall I merge? I recommend yes. Recommended because it's cheaper.`);
  expect(card.approve).toBe(false);
  expect(card.needs).toBe("Shall I merge?");
  expect(card.recommend).toBe("More than one recommendation. Pick one in the chat.");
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

it("takes only a request for nothing but a merge as one", () => {
  const only = (needs: string, recommend = needs) => mergeOnly({ needs, recommend });
  for (const asked of [
    "Approve merging PR #12.", "Approve: merge #12.", "Approve the merge of pull request #12", "Approve PR #12.",
    "Approve merging yoke-is/yoke#12, #13 and PR #14.", "Approve merging PR #12. It keeps drafts, and nothing else changes.",
    "Approve merging #30 once #12 lands.", "Approve: merge PR #12 once CI is green; a revert undoes it.",
    "Approve getting PR #12 merged.", "Approve merging PR #12. It changes yoke.is pages. A revert undoes it.",
  ]) expect([asked, only(asked)]).toEqual([asked, true]);
  expect(only("Approve.", "Merge PR #12.") && only("Approve the proposed fix.", "Merge PR #12.") && only("Approve merging PR #12.", "Merge it; a revert undoes it.")).toBe(true);
  for (const asked of [
    "Approve the post-merge deploy of PR #12.", "Approve merging PR #12. Then deploy it.", "Approve merging #12 and deploying it.", "Approve merging #12 once CI is green and deploying it.",
    "After you approve I merge #12.", "Approve the deploy since CI is green merge #12.", "Approve the release so #12 merges.",
    "Approve the merge-day deploy of #12.", "Approve not merging #12.", "Approve hacer merge de #12.", "Approve #12 を merge する。",
    "Approve getting PR #12 merged and the site deployed.", "Approve merging PR #12; a revert undoes it. Then deploy the site.",
    "Approve merging PR #12; a revert undoes it, then deploy.", "Approve merging PR #12. It adds the menu. Buy the seats too.",
  ]) expect([asked, only(asked)]).toEqual([asked, false]);
  expect(only("Approve merging PR #12.", "Merge PR #12, then deploy.") || only("Approve.", "Buy the seats, as #12 can't merge.")).toBe(false);
});

it("lists every pull request a merge approval names, once, only when it asks about merging", () => {
  const card = (needs: string, recommend = "") => ({ needs, why: "", recommend, approve: true, recommended: false });
  expect(mergePrs(card("Approve merging PR #1072."))).toEqual([{ repo: null, number: 1072 }]);
  expect(mergePrs(card("Approve merging yoke-is/yoke-site#12 after CI."))).toEqual([{ repo: "yoke-is/yoke-site", number: 12 }]);
  expect(mergePrs(card("Approve merging PR #30 once #12 lands."))).toEqual([{ repo: null, number: 30 }, { repo: null, number: 12 }]);
  expect(mergePrs(card("Approve merging PR #49.", "Merge PR #49 once CI is green."))).toEqual([{ repo: null, number: 49 }]);
  expect(mergePrs(card("Merge o/r#12 and O/R#12."))).toEqual([{ repo: "o/r", number: 12 }]);
  expect(mergePrs(card("Approve: Hazel merges #12."))).toEqual([{ repo: null, number: 12 }]);
  for (const asked of [
    "Approve getting yoke-is/yoke#12 merged and the site deployed.", "Approve getting the new menu (yoke-is/yoke#12) merged.", "Approve having https://github.com/yoke-is/yoke/pull/12 merged.",
    "yoke-is/yoke#12 is ready. Approve getting it merged.", "Approve yoke-is/yoke#12 to be merged.", "Approve the release so yoke-is/yoke#12 gets merged.",
  ]) expect([asked, mergePrs(card(asked))]).toEqual([asked, [{ repo: "yoke-is/yoke", number: 12 }]]);
  for (const done of [
    "Approve the deploy now that PR #12 is merged.", "Approve getting the banner live once #12 is merged.", "Approve getting the site live. PR #12 merged today.",
    "Approve getting the merged PR #12 deployed.", "Approve getting the changes from merged PR #12 live.", "Approve getting the seats, as #12 has merged.", "Approve getting main merged into PR #12.", "Approve getting a phone to test PR #12 (merged on Friday).",
  ]) expect([done, mergePrs(card(done))]).toEqual([done, null]);
  expect(mergePrs(card("Approve merging the release PR."))).toBeNull();
  expect(mergePrs(card("Approve asking for microphone access, see #12."))).toBeNull();
  expect(mergePrs(card("PR #5 was merged earlier; approve the release."))).toBeNull();
  expect(mergePrs(card("Approve queueing #12 in the merge queue."))).toBeNull();
  expect(mergePrs(card("Approve; the merge request for #12 is open."))).toBeNull();
  expect(mergePrs(card("Approve the release; merge window opens Monday, see #12."))).toBeNull();
  expect(mergePrs(card("Approve release, PR #12 is mergeable."))).toBeNull();
  expect(mergePrs(card("Approve the merger announcement, see #12."))).toBeNull();
});

it.each(["s-01MAMSQCNJYYXRXE45Z0TJJ6WP", "s-3f2b9c1a-7d4e-4b8a-9c2f-1a2b3c4d5e6f"])("reads a cited message from the project's server (%s)", async (id) => {
  const { citedMessages, stepPlace } = await import("./inboxCardLogic");
  expect(citedMessages(`Asked in msg-${id}.`)).toEqual([id]);
  expect(stepPlace(`Answer msg-${id} about PR #12.`, (m) => m === id)).toEqual({ kind: "message", id });
});

it("finds the place a step names first, a message only when the chat holds it", async () => {
  const { stepPlace } = await import("./inboxCardLogic");
  const id = "01MAMSQCNJYYXRXE45Z0TJJ6WP";
  const pr = { kind: "pr", repo: null, number: 12 };
  expect(stepPlace(`Review PR #12, asked in msg-${id}.`, () => true)).toEqual(pr);
  expect(stepPlace(`Answer msg-${id} about PR #12.`, () => true)).toEqual({ kind: "message", id });
  expect(stepPlace(`Answer msg-${id} about PR #12.`, () => false)).toEqual(pr);
  expect(stepPlace("Review yoke-is/yoke-site#7.", () => true)).toEqual({ kind: "pr", repo: "yoke-is/yoke-site", number: 7 });
  // A bare number that nothing calls a pull request may be anything.
  expect(stepPlace("Pick option #2.", () => true)).toBeNull();
});

it("hides every hidden marker, and says what is needed when nothing else is left", () => {
  const resolved = "<!-- yoke:resolved msg-01MA7K4A30SQ542A3WYBX82W3A -->";
  const card = askCard(`${NEEDS_ANSWER_MARKER}\n${resolved}\nThe key expired.\nWhich account should own it?`);
  expect([card.needs, card.why]).toEqual(["Which account should own it?", "The key expired."]);
  expect(askCard(`${NEEDS_ANSWER_MARKER}\n${resolved}`).needs).toBe("An answer from you.");
});

it("never shows a picture's code, says the picture is on the card, and offers no Approve", () => {
  for (const picture of ["![plan](data:image/png;base64,iVBORw0KGgo=)", "![plan](yoke-image:p.3.0.900.40.20)", "data:image/png;base64,iVBORw0KGgo="]) {
    const card = askCard(`${NEEDS_ANSWER_MARKER}\n${picture}\nShall I ship it?`);
    expect(card).toMatchObject({ needs: "Shall I ship it? It has a picture, shown below.", why: "The agent can't go on without your answer.", approve: false });
  }
  expect(askCard("Which?\n![a](data:image/png;base64,iVBORw0KGgo=)\n![b](data:image/png;base64,iVBORw0KGgo=)").needs).toBe("Which? It has pictures, shown below.");
  expect(askCard("![plan](data:image/png;base64,cut\nShall I ship it?").needs).toBe("Shall I ship it? It has a picture, which the chat shows.");
});
