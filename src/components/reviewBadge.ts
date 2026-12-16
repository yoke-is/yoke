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
