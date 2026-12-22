// Copy logs: Yoke's recent log on the clipboard, for a coding agent or a helper. The Mac cleans it
// first (`log_copy_text`, src-tauri/src/log_copy.rs); the dialog then shows exactly what was copied.
// Copying sends nothing. "Make a secret link" uploads that same text to yoke.is
// (src-tauri/src/log_link.rs), and only when pressed; the Mac keeps each link so it can be deleted.
import { call, render } from "../app";
import { button, h } from "../dom";
import { closeX } from "./closeX";
import { writeClipboard } from "./copyButton";

export type LogLink = { url: string; expires_at: string };

type State = {
  copying: boolean;
  text: string | null;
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
};

let state: State | null = null;

export const COPIED = "Your Yoke logs have been copied to your clipboard.";
const FAILED = "Couldn't put the logs on the clipboard. Try again.";
const LINK_COPIED = "The link is on your clipboard.";
export const LINK_NOTE =
  "Uploads exactly the text above to yoke.is, where anyone with the link can read it. It expires in 7 days, and you can delete it sooner.";

const message = (e: unknown, fallback: string) => (typeof e === "string" ? e : fallback);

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
  state = { copying: false, text: null, error: "", links: null, listError: "", making: false, deleting: new Set(), made: null, linkCopied: false };
  loadLinks(state);
  render();
}

function close() {
  state = null;
  render();
}

/** Clean and copy, inside the click: the clipboard write starts before the text is ready. */
export function copyLogs() {
  const s = state;
  if (!s || s.copying) return;
  s.copying = true;
  s.error = "";
  s.text = null;
  s.linkCopied = false;
  const text = call<string>("log_copy_text");
  const done = (error: string, shown: string | null) => {
    s.copying = false;
    s.error = error;
    s.text = shown;
    if (state === s) render();
  };
  // The text is shown only once the clipboard holds it, so the box is never more than was copied.
  void writeClipboard(text).then(
    () => text.then((t) => done("", t)),
    () => text.then(() => done(FAILED, null), (e: unknown) => done(typeof e === "string" ? e : FAILED, null)),
  );
  render();
}

/** Upload what the last copy showed; the Mac refuses when there is none. */
export function makeLink() {
  const s = state;
  if (!s || s.making || s.copying || s.text === null) return;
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
      s.error = message(e, "Couldn't make the link. Try again.");
      if (state === s) render();
    },
  );
  render();
}

export function copyLink(url: string) {
  const s = state;
  if (!s) return;
  void writeClipboard(Promise.resolve(url)).then(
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

const day = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

function linkRow(s: State, link: LogLink): HTMLElement {
  const deleting = s.deleting.has(link.url);
  return h(
    "li",
    { class: "copy-logs-link" },
    h("code", {}, link.url),
    h("span", { class: "muted" }, deleting ? "Deleting…" : `Expires ${day(link.expires_at)}`),
    button("Copy link", () => copyLink(link.url), "btn copy-logs-link-copy"),
    Object.assign(button("Delete link", () => deleteLink(link.url), "btn copy-logs-link-delete"), { disabled: deleting }),
  );
}

/** The dialog, or nothing while it is closed. */
export function copyLogsModal(): HTMLElement | null {
  const s = state;
  if (!s) return null;
  const status = s.copying
    ? "Cleaning and copying…"
    : s.making
      ? "Making the link…"
      : s.error || (s.linkCopied ? LINK_COPIED : s.text !== null ? COPIED : "");
  const links = s.links ?? [];
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h(
      "div",
      { class: "whats-new copy-logs", role: "dialog", "aria-modal": "true", "aria-label": "Copy logs" },
      closeX(close),
      h("h2", {}, "Copy logs"),
      h(
        "p",
        { class: "help" },
        "Puts Yoke's recent log on your clipboard, to paste to a coding agent such as Claude Code or Codex. First this Mac takes out keys, email addresses, the names of people in your projects, quoted phrases and any five words in a row that match your chats, and shows projects as project-1, project-2. Copying sends nothing anywhere.",
      ),
      status ? h("p", { class: `status${s.error ? " error" : ""}`, role: "status" }, status) : null,
      s.text !== null ? h("pre", { class: "copy-logs-text", "aria-label": "What was copied" }, s.text) : null,
      s.text !== null ? h("p", { class: "help copy-logs-link-note" }, LINK_NOTE) : null,
      s.listError ? h("p", { class: "status error copy-logs-list-error" }, s.listError) : null,
      links.length
        ? h("div", {}, h("h3", {}, "Your log links"), h("ul", { class: "copy-logs-links" }, ...links.map((l) => linkRow(s, l))))
        : null,
      h(
        "div",
        { class: "actions" },
        button("Close", close, "btn"),
        s.text !== null
          ? Object.assign(button("Make a secret link", makeLink, "btn copy-logs-make-link"), { disabled: s.making || s.copying })
          : null,
        Object.assign(button(s.text !== null ? "Copy again" : "Copy logs", copyLogs, "btn primary copy-logs-copy"), { disabled: s.copying || s.making }),
      ),
    ),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && close());
  return scrim;
}

/** Escape, from the app's one Escape handler: true when the dialog was open. */
export function escapeCopyLogs(): boolean {
  if (!state) return false;
  close();
  return true;
}
