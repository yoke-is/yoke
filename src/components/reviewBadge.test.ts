// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { agentReviewBadge, reviewBadge } from "./reviewBadge";

it("an agent's message to another agent says it is unreviewed unless it carries a notice", () => {
  const pill = (el: HTMLElement | null) => el && [el.textContent, el.title];
  expect(pill(agentReviewBadge("PASS for #952."))).toEqual(["Unreviewed", "Messages between agents aren't reviewed."]);
  expect(pill(agentReviewBadge("_Shown before review._\n\nPASS for #952."))).toEqual(pill(reviewBadge("_Shown before review._\n\nPASS.")));
  expect(pill(agentReviewBadge("<!-- yoke:quiet -->\n_Unreviewed: reply review is paused._\n\nDone.")))
    .toEqual(["Unreviewed", "Unreviewed: reply review is paused."]);
});
