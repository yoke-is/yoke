import { h } from "../dom";
import { reviewNotice, type Review } from "../thread";

export function reviewBadge(text: string, review?: Review): HTMLElement | null {
  if (review) {
    // Focusable, so the note and the original words are reachable without a pointer too.
    return h("span", {
      class: "review-badge reviewed",
      tabindex: "0",
      title: `Reviewer’s note: ${review.note}\n\nOriginal reply:\n${review.original}`,
    }, "Reviewed");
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
