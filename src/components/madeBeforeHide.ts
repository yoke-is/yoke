// Links for anyone made before Hide sensitive data still show their item's original text. A
// message's link is never sealed again; a task's or epic's is sealed at the floor once a refresh
// can read it. So does a message's link hidden before Hide hid task, epic and PR numbers: those
// it still shows. One notice above the window lists them, each with Revoke, and the latter with
// Make again, and reads the list again on a render once it is a minute old, so a link sealed or
// made since leaves it. Nothing is revoked or made again until the host presses a button. The
// core lists them (`Shares::made_before`).

import { call, render, select, setMode, state } from "../app";
import { controlContext, withContext } from "../context";
import { button, h } from "../dom";
import type { UiError } from "../logic";
import { WHOLE_LOG } from "../auditLogic";
import { beadLabel } from "../boardLogic";
import { closeControl, forgetBanner, isClosed } from "./bannerClose";
import { showInChat } from "./chatView";
import { pressToMakeAgain } from "./secretLinkButton";

export interface MadeBefore {
  project: string;
  target: { kind: "message" | "task" | "epic" | "audit"; id: string };
  /** A message's link that hides all but task, epic and PR numbers, rather than nothing. */
  ids_shown?: boolean;
}

/** How long Make again waits for the message to be drawn in its chat before saying it isn't there. */
export const MAKE_AGAIN_SEEK_MS = 10_000;
export const IDS_SHOWN_WHY = "still shows task, epic and PR numbers";
/** An audit log link made again, listed until the one it replaced is confirmed revoked. */
export const REPLACED_WHY = "the link it replaced may still open";
export const MESSAGE_NOT_HERE = "That message isn't in its project's chat now, so its link can't be made again from it. You can revoke it.";

const SLOT = "made-before-hide";
/** What the Mac listed; undefined until read, null after a read failed. */
let list: MadeBefore[] | null | undefined;
let reading = false;
/** A read asked for while one was under way, run when it ends. */
let again = false;
let readAt = 0;
/** How old the list may get before a render reads it again: a refresh may have sealed one since. */
export const MADE_BEFORE_REREAD_MS = 60_000;
const revoking = new Set<string>();
let note: string | null = null;

const keyOf = (l: MadeBefore) => `${l.project} ${l.target.kind} ${l.target.id}`;
const said = (e: unknown, otherwise: string) => (e as UiError | null)?.message || otherwise;

/** Read the list again: after a revoke, or a link changed in the Share dialog. */
export async function rereadMadeBefore() {
  if (reading) {
    again = true;
    return;
  }
  reading = true;
  try {
    list = (await call<MadeBefore[]>("item_shares_made_before")) ?? [];
    if (!list.length) forgetBanner(SLOT);
  } catch {
    // A list on screen stays; a window that can't read it (a guest's) shows nothing.
    if (list === undefined) list = null;
  } finally {
    reading = false;
    readAt = Date.now();
  }
  render();
  if (again) {
    again = false;
    void rereadMadeBefore();
  }
}

async function revoke(l: MadeBefore) {
  const key = keyOf(l);
  if (revoking.has(key)) return;
  revoking.add(key);
  note = null;
  render();
  try {
    await call("item_share_revoke", { id: l.project, target: l.target });
    note = "Revoked. That link no longer opens.";
  } catch (e) {
    note = said(e, "Couldn't revoke that link.");
  } finally {
    revoking.delete(key);
    void rereadMadeBefore();
  }
}

/** Opens the message in its project's chat and presses its link button there, so its Share dialog
 *  makes the link again from the words the chat shows: the Mac keeps no copy of them. */
function makeAgain(l: MadeBefore) {
  const { project, target } = l;
  note = null;
  select(project);
  setMode({ kind: "view" });
  showInChat(project, target.id);
  const key = `message-secret-link:${project}:${target.id}`;
  const until = Date.now() + MAKE_AGAIN_SEEK_MS;
  const seek = () => {
    const control = document.querySelector<HTMLButtonElement>(`[data-focus-key="${CSS.escape(key)}"]`);
    if (control) pressToMakeAgain(control);
    else if (Date.now() < until) setTimeout(seek, 100);
    else {
      note = MESSAGE_NOT_HERE;
      render();
    }
  };
  seek();
}

/** What the row calls the item: its kind and short id, in the project it was shared from. */
export function madeBeforeLabel(l: MadeBefore, projectName: string): string {
  const { kind, id } = l.target;
  if (kind === "audit") return `${projectName}: ${id === WHOLE_LOG ? "audit log" : "audit log entry"}`;
  // A reply is shared as `turn#n`: its row says which, so two replies of one message differ.
  const [turn, reply] = id.split("#");
  const item = kind === "message" ? `message msg-${turn}${reply === undefined ? "" : ` reply ${Number(reply) + 1}`}` : beadLabel(id, kind === "epic");
  return `${projectName}: ${item}`;
}

/** The notice, while any such link is left and the host hasn't closed it for this list. */
export function madeBeforeBar(): HTMLElement | null {
  if (!reading && (list === undefined || Date.now() - readAt >= MADE_BEFORE_REREAD_MS)) void rereadMadeBefore();
  // A removed project's links are revoked at launch (`Shares::forget_removed`), not from here.
  const shown = list?.flatMap((l) => {
    const p = state.projects.find((p) => p.id === l.project);
    return p ? [{ ...l, name: p.name }] : [];
  });
  if (!shown?.length) return note ? h("div", { class: "made-before-bar", role: "status" }, h("p", {}, note), closeNote()) : null;
  const message = shown.map(keyOf).sort().join("\n");
  if (isClosed(SLOT, message)) return null;
  const n = shown.length;
  const audits = shown.filter((l) => l.target.kind === "audit").length;
  const ids = shown.filter((l) => l.ids_shown && l.target.kind !== "audit").length;
  const lead = audits === n
    ? n === 1
      ? "This link was made again, but the one it replaced may still open. Revoke it to close both."
      : `These ${n} links were made again, but the ones they replaced may still open. Revoke each to close both.`
    : audits
    ? `These ${n} links may show more than you mean them to. Each row says why. Revoke any you no longer want open.`
    : ids === 0
    ? n === 1
      ? "This link was made before Hide sensitive data and still shows its original text to anyone who has it. Revoke any you no longer want open."
      : `These ${n} links were made before Hide sensitive data and still show their original text to anyone who has them. Revoke any you no longer want open.`
    : ids === n
      ? n === 1
        ? "This message link was made before Hide sensitive data hid task, epic and PR numbers and still shows them to anyone who has it. Make it again to hide them, or revoke it."
        : `These ${n} message links were made before Hide sensitive data hid task, epic and PR numbers and still show them to anyone who has them. Make each again to hide them, or revoke it.`
      : `These ${n} links show anyone who has them more than Hide sensitive data hides now. Make a message link again to hide its task, epic and PR numbers, or revoke any you no longer want open.`;
  return h(
    "div",
    { class: "made-before-bar", role: "region", "aria-label": audits ? "Links to check" : "Links made before Hide sensitive data" },
    h("div", { class: "made-before-head" }, h("p", {}, lead), closeControl(SLOT, message, "Close this notice")),
    ...shown.map((l) => {
      const label = madeBeforeLabel(l, l.name);
      const busy = revoking.has(keyOf(l));
      const go = withContext(button(busy ? "Revoking…" : "Revoke", () => void revoke(l), "link"), controlContext(`Revoke the link to ${label}`));
      (go as HTMLButtonElement).disabled = busy;
      // Its words aren't in the chat to make it from, so an audit log link offers Revoke alone.
      if (l.target.kind === "audit") return h("div", { class: "made-before-row" }, h("span", {}, label), h("span", { class: "made-before-why" }, REPLACED_WHY), go);
      // Beside links listed for another reason, each other row says what it still shows.
      const original = ids || audits ? h("span", { class: "made-before-why" }, "still shows its original text") : null;
      if (!l.ids_shown) return h("div", { class: "made-before-row" }, h("span", {}, label), original, go);
      const again = withContext(button("Make again", () => makeAgain(l), "link made-before-again"), controlContext(`Make the link to ${label} again`));
      (again as HTMLButtonElement).disabled = busy;
      return h("div", { class: "made-before-row" }, h("span", {}, label), h("span", { class: "made-before-why" }, IDS_SHOWN_WHY), again, go);
    }),
    note ? h("p", { role: "status" }, note) : null,
  );
}

function closeNote() {
  return button("OK", () => ((note = null), render()), "link");
}

/** Forget what was read (tests). */
export function forgetMadeBefore() {
  list = undefined;
  reading = false;
  again = false;
  readAt = 0;
  revoking.clear();
  note = null;
}
