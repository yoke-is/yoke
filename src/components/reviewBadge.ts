import { h } from "../dom";
import { reviewNotice } from "../thread";

export function reviewBadge(text: string): HTMLElement | null {
  const notice = reviewNotice(text);
  if (!notice) return null;
  if (notice === "Shown before review.") {
    return h("span", {
      class: "review-badge",
      title: "This message appeared before any review. If a reviewer has a correction, it will appear below.",
    }, "Shown before review");
  }
  return h("span", { class: "review-badge", title: notice }, "Unreviewed");
}

/** An agent's message to another agent never goes to the reply reviewer, so one without a notice
 *  says it is unreviewed. */
export function agentReviewBadge(text: string): HTMLElement {
  return reviewBadge(text) ?? h("span", { class: "review-badge", title: "Messages between agents aren't reviewed." }, "Unreviewed");
}
