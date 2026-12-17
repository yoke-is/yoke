import { expect, it } from "vitest";
import { approvalMessage, askCard, taskCard } from "./inboxCardLogic";
import { NEEDS_ANSWER_MARKER } from "./thread";

it("reads labelled lines of an agent's question as its why and recommendation", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nShall I merge the release PR now?\nWhy: the queue closes at 5pm and two fixes ride on it.\nRecommendation: merge now; it's reversible with a revert.`);
  expect(card).toEqual({
    needs: "Shall I merge the release PR now?",
    why: "the queue closes at 5pm and two fixes ride on it.",
    recommend: "merge now; it's reversible with a revert.",
    approve: true,
  });
});

it("finds the question, the sentence before it and a recommending sentence in plain prose", () => {
  const card = askCard(`${NEEDS_ANSWER_MARKER}\nThe deploy key expired overnight. Which account should own the new one? I recommend the team account, so it outlives anyone leaving.`);
  expect(card.needs).toBe("Which account should own the new one?");
  expect(card.why).toBe("The deploy key expired overnight.");
  expect(card.recommend).toBe("I recommend the team account, so it outlives anyone leaving.");
  expect(card.approve).toBe(true);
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
    .toEqual({ needs: "Approve merging the PR.", why: "Merges at very high risk wait for you.", recommend: "Merge it after CI.", approve: true });
  expect(taskCard({ blocked: true, why: "waits on task-1", how: "Finish task-1.", blockers: ["yoke-1"], approve: false }))
    .toEqual({ needs: "Finish task-1.", why: "waits on task-1", recommend: "Discuss it with the project lead.", approve: false });
});

it("approves to the agent that asked, or to the Concierge", () => {
  expect(approvalMessage("vale")).toBe("@vale Approved. Go ahead.");
  expect(approvalMessage(undefined)).toBe("Approved. Go ahead.");
});
