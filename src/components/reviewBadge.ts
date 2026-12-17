import { h } from "../dom";
import { reviewNotice, type Review } from "../thread";

export function reviewBadge(text: string, review?: Review): HTMLElement | null {
  if (review) {
    const about = `Reviewer’s note: ${review.note}\n\nOriginal reply:\n${review.original}`;
    // A tooltip shows on hover only; the description gives a screen reader the same words.
    return h("span", { class: "review-badge reviewed", tabindex: "0", title: about, "aria-description": about }, "Reviewed");
  }
  const notice = reviewNotice(text);
  if (!notice) return null;
  if (notice === "Shown before review.") {
    return h("span", {
      class: "review-badge",
      title: "This message appeared before any review. If a reviewer edits it, the edit will take its place here.",
    }, "Shown before review");
  }
  return h("span", { class: "review-badge", title: notice }, "Unreviewed");
}
