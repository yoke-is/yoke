import { h } from "../dom";
import { reviewNotice } from "../thread";

export function reviewBadge(text: string): HTMLElement | null {
  const notice = reviewNotice(text);
  if (!notice) return null;
  const label = notice === "Shown before review." ? "Shown before review" : "Unreviewed";
  return h("span", { class: "review-badge", title: notice }, label);
}
