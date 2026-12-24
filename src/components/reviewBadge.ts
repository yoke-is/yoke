import { h } from "../dom";
import type { Review } from "../thread";

/** Marks a reply whose words a reviewer replaced, as earlier versions of Yoke let one do. Replies
 *  aren't checked now, so no other message carries a pill. */
export function reviewBadge(review?: Review): HTMLElement | null {
  if (!review) return null;
  const about = `Reviewer’s note: ${review.note}\n\nOriginal reply:\n${review.original}`;
  // A tooltip shows on hover only; the description gives a screen reader the same words.
  return h("span", { class: "review-badge", tabindex: "0", title: about, "aria-description": about }, "Reviewed");
}
