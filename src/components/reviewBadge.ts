import { h } from "../dom";
import { reviewNotice } from "../thread";

export function reviewBadge(text: string): HTMLElement | null {
  const notice = reviewNotice(text);
  return notice ? h("span", { class: "review-badge", title: notice }, "Unreviewed") : null;
}
