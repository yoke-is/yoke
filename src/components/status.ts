// Status pieces both views show: the last action's notice and "can't reach".
import { X } from "lucide";
import { refreshProject, render, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h, mount } from "../dom";
import { isUnreachable, problemDetail, type Project, type UiError } from "../logic";
import { closeControl, forgetBanner, isClosed } from "./bannerClose";
import { codeRuns } from "./codeSnippet";
import { iconButton } from "./icons";
import { saidNews } from "../attention";
import { withSettingsLinks } from "../settingsLink";

/** The last action's result, on the Board. */
export function noticeLine(): HTMLElement | null {
  if (!state.notice) return null;
  const { cls, words } = noticeWords(state.notice);
  return h("p", { class: cls }, ...words);
}

function noticeWords(notice: string) {
  // Task news quotes what people and agents wrote, so it stays plain.
  const news = notice === saidNews();
  return { cls: news ? "notice notice-lines" : "notice", words: news ? [notice] : withSettingsLinks(notice) };
}

let chatBox: { el: HTMLElement; words: HTMLElement; close: HTMLElement; shown: string } | null = null;
/** The last action's result, between the thread and the message box, so it is in sight wherever the
 *  reader is in the thread. One element, there while it has nothing to say: a screen reader reads out
 *  what is put into a status it already has, and a redraw that changes nothing isn't read again. */
export function chatNotice(): HTMLElement {
  if (!chatBox) {
    const words = h("div", { class: "chat-notice-words", role: "status" });
    const close = iconButton(X, "Close this notice", () => { state.notice = null; render(); }, "banner-close");
    chatBox = { el: h("div", {}, words), words, close, shown: "" };
  }
  const { el, words, close } = chatBox;
  const said = state.notice ? noticeWords(state.notice) : { cls: "", words: [] };
  const now = `${said.cls} ${state.notice ?? ""}`;
  if (now !== chatBox.shown) {
    chatBox.shown = now;
    el.className = said.cls;
    words.replaceChildren(...said.words);
    mount(el, [words, state.notice ? close : null]);
  }
  return el;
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
