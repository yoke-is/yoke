// Status pieces both views show: the last action's notice and "can't reach".
import { refreshProject, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import { isUnreachable, problemDetail, type Project, type UiError } from "../logic";
import { closeControl, forgetBanner, isClosed } from "./bannerClose";
import { codeRuns } from "./codeSnippet";
import { reviewNotice } from "../chat";
import { saidNews } from "../attention";
import { withSettingsLinks } from "../settingsLink";

/** Messages held for reply review, in any project; shown apart from the last action's result. */
export function reviewLine(): HTMLElement | null {
  const held = reviewNotice();
  return held ? h("p", { class: "notice review-notice", role: "status" }, held) : null;
}

/** The last action's result; shown in whichever view is open. */
export function noticeLine(): HTMLElement | null {
  if (!state.notice) return null;
  // Task news quotes what people and agents wrote, so it stays plain.
  const news = state.notice === saidNews();
  return h("p", { class: news ? "notice notice-lines" : "notice" }, ...(news ? [state.notice] : withSettingsLinks(state.notice)));
}

/** The project's kitchen error when it's "can't reach" (or a timeout). */
export function unreachableProblem(p: Project): UiError | null {
  const st = state.status.get(p.id);
  // Reached again: the next time it can't be, the closed notice shows again.
  if (st && typeof st === "object" && "agents" in st) forgetBanner(`unreachable:${p.id}`);
  return st && typeof st === "object" && "kind" in st && isUnreachable(st) ? st : null;
}

/** Null once closed, until the error changes: the agents panel and the project's red light still say so. */
export function unreachableBanner(p: Project, e: UiError): HTMLElement | null {
  const slot = `unreachable:${p.id}`;
  if (isClosed(slot, e.message)) return null;
  return withContext(
    h(
      "div",
      { class: "banner" },
      h("span", {}, h("strong", {}, `Can't reach ${p.kitchen.host}.`), " ", ...codeRuns(problemDetail(p.kitchen.host, e.message))),
      h("span", { class: "spacer" }),
      withContext(button("Try again", () => refreshProject(p.id), "btn"), controlContext(`Retry reaching ${p.kitchen.host}`, p)),
      closeControl(slot, e.message, "Close this notice"),
    ),
    { kind: "status", project: p.name, problem: e.message },
  );
}
