// Copy logs: Yoke's recent log on the clipboard, for a coding agent or a helper. Opening the dialog
// has the Mac clean the log (`log_copy_text`, src-tauri/src/log_copy.rs), which can take seconds,
// and shows the result; Copy logs then writes that text, already in hand, inside its click, so
// WebKit still counts the write as the person's. Copying sends nothing. "Make a secret link"
// uploads that same text to yoke.is (src-tauri/src/log_link.rs), and only when pressed, as the person
// signed in to Yoke: signed out, the press asks for that first. The Mac keeps each link so it can be
// deleted.
import { call, render } from "../app";
import { button, focusKeyed, h } from "../dom";
import { provideHelpOffer } from "../help";
import { awaitsSignIn, dropSignIn, signedIn, signInAgain } from "../signin";
import { closeX } from "./closeX";
import { writeClipboard } from "./copyButton";
import { modal } from "./modal";

export type LogLink = { url: string; expires_at: string; pending?: boolean };

type State = {
  /** The Mac is cleaning the log. */
  cleaning: boolean;
  /** The cleaned log, once the Mac has it; what Copy logs writes and a link uploads. */
  text: string | null;
  /** The clipboard took `text`. */
  copied: boolean;
  error: string;
  /** The live links, newest first; null until this Mac's list has been read. */
  links: LogLink[] | null;
  /** Why this Mac's list of links couldn't be read; kept until the dialog closes. */
  listError: string;
  making: boolean;
  /** Links whose delete is on its way. */
  deleting: Set<string>;
  /** The link last made in this dialog, shown with its own Copy link. */
  made: string | null;
  linkCopied: boolean;
  /** Where the next redraw puts focus: into the dialog as it opens, onto Copy logs once the
   *  text is ready. */
  focusNext: "close" | "copy" | null;
  /** The dialog, made once so a redraw keeps it mounted, modal, and its focus where it was. */
  scrim: HTMLElement;
  box: HTMLElement;
  release: (refocus?: boolean) => void;
};

let state: State | null = null;

export const COPIED = "Your Yoke logs have been copied to your clipboard.";
export const READY = "This is what Copy logs puts on your clipboard.";
const FAILED = "Couldn't put the logs on the clipboard. Try again.";
const LINK_COPIED = "The link is on your clipboard.";
export const LINK_NOTE =
  "Uploads exactly the text above to yoke.is, where anyone with the link can read it. You need to be signed in: yoke.is keeps which Yoke account made the link, and doesn't show it to people who open it. The link expires in 7 days, and you can delete it sooner.";
/** What the Sign in step is for, when the press finds no one signed in. */
const MAKE = "make a secret link";
const REFUSED = "Your sign-in wasn't accepted, so no link was made.";

const message = (e: unknown, fallback: string) => (typeof e === "string" ? e : ((e as { message?: string } | null)?.message ?? fallback));

function loadLinks(s: State) {
  call<LogLink[]>("log_links").then(
    (links) => {
      s.links = links;
      if (state === s) render();
    },
    (e: unknown) => {
      s.links = [];
      s.listError = message(e, "Couldn't read this Mac's list of log links.");
      if (state === s) render();
    },
  );
}

export function openCopyLogs() {
  if (state) return;
  const box = h("div", { class: "whats-new copy-logs", "aria-label": "Copy logs" });
  const scrim = h("div", { class: "whats-new-scrim" }, box);
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  // A held Enter presses once: its repeats would land on whatever has focus by then.
  box.addEventListener("keydown", (e) => e.key === "Enter" && e.repeat && e.preventDefault());
  const from = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  state = {
    cleaning: false,
    text: null,
    copied: false,
    error: "",
    links: null,
    listError: "",
    making: false,
    deleting: new Set(),
    made: null,
    linkCopied: false,
    focusNext: "close",
    scrim,
    box,
    release: modal(box, { escape: () => close(), from }),
  };
  loadLinks(state);
  clean();
}

/** Help's greeting offers Copy Logs, which opens this dialog. */
export function offerCopyLogs() {
  provideHelpOffer("logs", () => openCopyLogs());
}

function close() {
  state?.release();
  state = null;
  dropSignIn(MAKE);
  render();
}

/** Have the Mac clean the log. Copy logs waits for it, so its click never does. */
export function clean() {
  const s = state;
  if (!s || s.cleaning || s.making) return;
  s.cleaning = true;
  s.error = "";
  s.text = null;
  s.copied = false;
  s.linkCopied = false;
  call<string>("log_copy_text").then(
    (t) => {
      s.cleaning = false;
      s.text = t;
      s.focusNext = "copy";
      if (state === s) render();
    },
    (e: unknown) => {
      s.cleaning = false;
      s.error = message(e, "Couldn't clean the logs. Try again.");
      if (state === s) render();
    },
  );
  render();
}

/** Put the cleaned log on the clipboard, inside the click: the text is already here. */
export function copyLogs() {
  const s = state;
  if (!s || s.cleaning || s.text === null) return;
  s.error = "";
  s.linkCopied = false;
  void writeClipboard(s.text).then(
    () => {
      s.copied = true;
      if (state === s) render();
    },
    () => {
      s.error = FAILED;
      if (state === s) render();
    },
  );
}

/** Upload the text the dialog shows, once the person is signed in; a sign-in that ends after the
 *  dialog closed uploads nothing. */
export function makeLink() {
  const s = state;
  if (!s || !canMake(s) || awaitsSignIn(MAKE)) return;
  signedIn(MAKE, () => upload(s));
  render();
}

const canMake = (s: State) => s.copied && !s.making && !s.cleaning;

/** The text must have been copied; the Mac refuses when it has none. `again`: this follows a sign-in
 *  that yoke.is asked for, so another refusal is said rather than asked about once more. */
function upload(s: State, again = false) {
  if (state !== s || !canMake(s)) return;
  s.making = true;
  s.error = "";
  s.linkCopied = false;
  call<LogLink>("log_link_make").then(
    (link) => {
      s.making = false;
      s.made = link.url;
      s.links = [link, ...(s.links ?? []).filter((l) => l.url !== link.url)];
      if (state === s) render();
    },
    (e: unknown) => {
      s.making = false;
      if (state !== s) return;
      // The saved sign-in no longer works: the Sign in step comes up, and then goes on with the link.
      if (again && (e as { kind?: string } | null)?.kind === "auth") s.error = REFUSED;
      else if (!signInAgain(e, MAKE, () => upload(s, true))) s.error = message(e, "Couldn't make the link. Try again.");
      loadLinks(s);
      if (state === s) render();
    },
  );
  render();
}

export function copyLink(url: string) {
  const s = state;
  if (!s) return;
  void writeClipboard(url).then(
    () => {
      s.linkCopied = true;
      s.error = "";
      if (state === s) render();
    },
    () => {
      s.error = "Couldn't put the link on the clipboard. Try again.";
      if (state === s) render();
    },
  );
}

export function deleteLink(url: string) {
  const s = state;
  if (!s || s.deleting.has(url)) return;
  s.deleting.add(url);
  s.error = "";
  call<string>("log_link_delete", { url }).then(
    () => {
      s.deleting.delete(url);
      s.links = (s.links ?? []).filter((l) => l.url !== url);
      if (s.made === url) {
        s.made = null;
        s.linkCopied = false;
      }
      if (state === s) render();
    },
    (e: unknown) => {
      s.deleting.delete(url);
      s.error = message(e, "Couldn't delete the link. Try again.");
      if (state === s) render();
    },
  );
  render();
}

/** A button that keeps focus while it can't be pressed: disabled, it would hand focus to the X, and
 *  the next Enter would close the dialog. Its action refuses the press itself. */
function resting(b: HTMLButtonElement, off: boolean): HTMLButtonElement {
  if (off) b.setAttribute("aria-disabled", "true");
  return b;
}

const day = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

function linkRow(s: State, link: LogLink): HTMLElement {
  const deleting = s.deleting.has(link.url);
  return h(
    "li",
    { class: "copy-logs-link", "data-url": link.url },
    link.pending ? h("span", {}, "Upload not confirmed. Delete any stored copy.") : h("code", {}, link.url),
    h("span", { class: "muted" }, deleting ? "Deleting…" : link.pending ? "" : `Expires ${day(link.expires_at)}`),
    link.pending ? null : button("Copy link", () => copyLink(link.url), "btn copy-logs-link-copy"),
    resting(button("Delete link", () => deleteLink(link.url), "btn copy-logs-link-delete"), deleting),
  );
}

/** Which control has focus inside `box`, so the redraw can give it back. */
function focused(box: HTMLElement): string | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || !box.contains(el)) return null;
  const url = el.closest<HTMLElement>("[data-url]")?.dataset.url;
  return `${el.tagName}.${[...el.classList].join(".")}${url ? `|${url}` : ""}`;
}

function refocus(box: HTMLElement, was: string | null) {
  if (!was) return;
  const [sel, url] = was.split("|");
  const scope = url ? [...box.querySelectorAll<HTMLElement>("[data-url]")].find((r) => r.dataset.url === url) : box;
  const el = scope?.querySelector<HTMLElement>(sel.toLowerCase().replace(/\.$/, ""));
  // The control is gone or can't be pressed: the heading takes focus, since on the X Enter would close the dialog.
  const target = el && !(el as HTMLButtonElement).disabled ? el : box.querySelector<HTMLElement>("h2");
  target?.focus();
}

/** The dialog, or nothing while it is closed. */
export function copyLogsModal(): HTMLElement | null {
  const s = state;
  if (!s) return null;
  // What is under way, and apart from it what went wrong, so neither hides the other.
  const status = s.cleaning
    ? "Cleaning the log on this Mac…"
    : s.making
      ? "Making the link…"
      : s.error
        ? ""
        : s.linkCopied
          ? LINK_COPIED
          : s.copied
            ? COPIED
            : s.text !== null
              ? READY
              : "";
  const links = s.links ?? [];
  const was = focused(s.box);
  const parts: (HTMLElement | null)[] = [
    focusKeyed(closeX(close), "copy-logs:x"),
    h("h2", { tabindex: "-1" }, "Copy logs"),
    h(
      "p",
      { class: "help" },
      "Puts Yoke's recent log on your clipboard, to paste to a coding agent such as Claude Code or Codex. It keeps only what Yoke knows is safe: its own fixed words, times, counts, ids and kinds of errors. Everything else, such as chat, names, paths and links, reads [hidden]. Copying sends nothing anywhere.",
    ),
    status ? h("p", { class: "status", role: "status" }, status) : null,
    s.error ? h("p", { class: "status error", role: "alert" }, s.error) : null,
    s.text !== null ? h("pre", { class: "copy-logs-text", tabindex: "0", "aria-label": "The cleaned log" }, s.text) : null,
    s.copied ? h("p", { class: "help copy-logs-link-note" }, LINK_NOTE) : null,
    s.listError ? h("p", { class: "status error copy-logs-list-error" }, s.listError) : null,
    links.length
      ? h("div", {}, h("h3", {}, "Your log links"), h("ul", { class: "copy-logs-links" }, ...links.map((l) => linkRow(s, l))))
      : null,
    h(
      "div",
      { class: "actions" },
      focusKeyed(button("Close", close, "btn copy-logs-close"), "copy-logs:close"),
      s.copied ? focusKeyed(resting(button("Make a secret link", makeLink, "btn copy-logs-make-link"), s.making || awaitsSignIn(MAKE)), "copy-logs:make", "copy-logs:close") : null,
      s.text === null && !s.cleaning
        ? Object.assign(button("Try again", clean, "btn primary copy-logs-clean"), { disabled: s.making })
        : Object.assign(button(s.copied ? "Copy again" : "Copy logs", copyLogs, "btn primary copy-logs-copy"), { disabled: s.cleaning }),
    ),
  ];
  s.box.replaceChildren(...parts.filter((p): p is HTMLElement => p !== null));
  refocus(s.box, was);
  const next = s.focusNext && s.box.querySelector<HTMLElement>(`button.copy-logs-${s.focusNext}:not(:disabled)`);
  if (next) {
    s.focusNext = null;
    // The first draw isn't on the page yet: focus once the redraw has mounted it.
    if (s.box.isConnected) next.focus();
    else queueMicrotask(() => next.isConnected && next.focus());
  }
  return s.scrim;
}
/** Escape, from the app's one Escape handler: true when the dialog was open. */
export function escapeCopyLogs(): boolean {
  if (!state) return false;
  close();
  return true;
}
