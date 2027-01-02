import { AlignLeft, Check, ChevronRight, Link, List, Mail, Shield } from "lucide";
import { button, focusAgain, h } from "../dom";
import { connectionPauseReason, connectionsRunning, onStop } from "../stopSignal";
import { LINK_COPIED_MS, writeClipboard } from "./copyButton";
import { defaultHide, hideSensitiveControl, hideSensitiveShown, rememberHide } from "./hideSensitive";
import { icon, type Icon } from "./icons";
import { FORGOTTEN, streamEnds } from "../liveStreamLogic";
import "./secretShare.css";

export type SecretLinkVisibility = "anyone" | "members";

export type SecretShareLink = Readonly<{
  url: string;
  visibility: SecretLinkVisibility;
  /** Hide sensitive data, as the link was last made or changed with. */
  hide?: boolean;
  pending?: "visibility" | "revoke";
  /** Made for anyone before Hide sensitive data: its page still shows the original text. */
  made_before?: boolean;
  /** A message's link sealed with Hide sensitive data before it hid task, epic and PR numbers. */
  ids_shown?: boolean;
  /** Its address works once the Mac has sent the item, which it hasn't yet. */
  sending?: boolean;
  /** A live stream's end, when its server ends it by itself, in ms since the epoch. */
  ends_at?: number;
  /** A thread's link that takes in what is written in the thread later. */
  follows?: boolean;
  /** A live stream its server holds paused: while everything is stopped, or `held` by something a
   *  Resume here doesn't undo. */
  paused?: boolean | "held";
  /** A live stream on a server this Yoke doesn't use: it can only be forgotten on this Mac. */
  other_server?: boolean;
}>;

/** An item's copy options appear only when given: a message has them, tasks and epics share just the link. */
export type SecretShareItem = {
  title: string;
  textBlock?: string;
  headers?: string;
  link?: SecretShareLink;
  /** A whole reply thread, which goes on after its link is made. */
  thread?: boolean;
  /** What of the thread is for chosen people only: whether its name is, and how many messages; or it couldn't be read. */
  private?: { name: boolean; messages: number } | "unread";
  /** Why the thread's link takes in nothing more, if it doesn't: now, and `watch` as that changes. */
  stopped?: { now(): keyof typeof THREAD_STOPPED | undefined; watch(told: () => void): () => void };
  /** The project's links live in a room only its owner is in (its own room is on another relay,
   *  such as the test server), so a members-only link opens for the owner alone. */
  membersApart?: boolean;
  /** The whole project, live: anyone with the link always gets Hide sensitive data, and ending
   *  the link stops the stream. */
  stream?: boolean;
};

/** Actions bound to the selected item. Observe cancellation before starting new work.
 * A link already committed must remain discoverable when the item is reopened. */
export type SecretShareActions = {
  /** The link's address at once, before its item is sent; `createLink` then sends it. */
  addressLink?(visibility: SecretLinkVisibility, hide: boolean, signal: AbortSignal): Promise<SecretShareLink>;
  createLink(visibility: SecretLinkVisibility, hide: boolean, signal: AbortSignal): Promise<SecretShareLink>;
  setVisibility(link: SecretShareLink, visibility: SecretLinkVisibility, hide: boolean, signal: AbortSignal): Promise<SecretShareLink>;
  emailLink?(link: SecretShareLink, recipient: string, signal: AbortSignal): Promise<void>;
  revokeLink(link: SecretShareLink, signal: AbortSignal): Promise<void>;
  /** A live stream something else holds paused: set it live again. */
  setLive?(link: SecretShareLink, signal: AbortSignal): Promise<SecretShareLink>;
};

/** A change that failed, with the link as the Mac knows it since: the change may have been refused
 *  outright rather than left unconfirmed, or the link may be gone. */
export class KnownLink extends Error {
  constructor(readonly reason: unknown, readonly link: SecretShareLink | undefined) {
    super("The link is known.");
  }
}

const THREAD_FOLLOWED = "Shows the thread as it goes on: later messages are added while Yoke is open on this Mac. Once any of the thread is in a channel that is private, or may have been, or it is named in one, nothing more is added.";
/** Of a link that takes in nothing more. */
const THREAD_STOPPED = {
  private: "No longer takes in later messages: some of the thread is in a channel that is private, or may have been, or it was named in one.",
  too_large: "No longer takes in later messages: the thread is too long for one page.",
};
/** Of a link made before links took in later messages, whose host was told so. */
const THREAD_FIXED = "Holds the messages in the thread when the link was made. To include later ones, revoke it and make a new link. Changing who can view it can include them too.";

// Not the older key, whose "anyone" could be the old default rather than a person's choice.
const itemChoice = { key: "yoke.secret-share.visibility.chosen", version: 0 };
// Apart from an item's: anyone for one message must not start a whole project's stream at anyone.
const streamChoice = { key: "yoke.live-stream.visibility.chosen", version: 0 };
let visibilityVersion = 0;

/** Who a new link opens for: project members, until the person picks anyone with the link. A live
 *  stream keeps its own choice. */
export function defaultVisibility(stream = false): SecretLinkVisibility {
  try { return localStorage.getItem((stream ? streamChoice : itemChoice).key) === "anyone" ? "anyone" : "members"; }
  catch { return "members"; }
}

function rememberVisibility(visibility: SecretLinkVisibility, version: number, stream = false) {
  const choice = stream ? streamChoice : itemChoice;
  // A confirmed change can return after the person makes a newer choice in another dialog.
  if (version < choice.version) return;
  choice.version = version;
  try { localStorage.setItem(choice.key, visibility); } catch { /* storage may be unavailable */ }
}

/** How the dialog opens. With `create`, it makes the item's link at once when there is none; with
 *  `again`, it makes a link that still shows ids again at once. `made` hears the address of the link
 *  it opened with or made, or null when there is none; `copied` settles true once that address is on
 *  the clipboard. Closing gives the keyboard back to `from`, the button that opened it, or to the one
 *  a redraw put in its place. */
export type SecretShareOpening = { from?: HTMLElement; create?: boolean; again?: boolean; made?: (url: string | null) => void; copied?: Promise<boolean> };

export const MADE_BEFORE_HIDE = "Made before Hide sensitive data. This link still shows the original text: revoke it to stop that.";
export const IDS_SHOWN = "Made before Hide sensitive data hid task, epic and PR numbers, so this link still shows them. Make it again to hide them: the old link stops opening.";

/** What a thread's link would hold that was private, and when it goes; `made`: it has a link already. */
function privateWords(held: NonNullable<SecretShareItem["private"]>, made: boolean): string {
  const goes = (what: string) => made
    ? `Any new link made here, as when you open it to anyone or change Hide sensitive data, ${what}.` : `The link ${what}.`;
  if (held === "unread") return `Yoke couldn't check whether anything in this thread is private. ${goes("will include it if so")}`;
  const { name, messages: n } = held;
  const what = name ? `This thread's name${n ? ` and ${n} of its messages` : ""}` : `${n} message${n === 1 ? "" : "s"} in this thread`;
  const many = n + Number(name) > 1;
  return `${what} ${many ? "are" : "is"} private, for chosen people only. ${goes(`will include ${many ? "them" : "it"}`)}`;
}

/** An action that ended well and has already said so in the status line. */
class Settled extends Error {}

/** The reason the Mac gave for refusing a command, written for the person, as a command's error
 *  reaches the window (`{ kind, message }`); anything else, such as a script error, has none. A
 *  sentence or two fits the status line: a longer one is no reason written for it. */
function macReason(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const { kind, message } = error as { kind?: unknown; message?: unknown };
  const said = typeof kind === "string" && typeof message === "string" ? message.trim() : "";
  return said && said.length <= 300 ? said : null;
}

export function openSecretShare(item: SecretShareItem, actions: SecretShareActions, opening: SecretShareOpening = {}): HTMLDialogElement {
  let link = item.link;
  let justCopied = false;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let visibility = link?.visibility ?? defaultVisibility(item.stream);
  /** A stream whose last change of who can watch the server never confirmed. */
  const streamUnsure = () => !!item.stream && link?.pending === "visibility";
  // A live stream can't be watched by anyone with it unhidden: nobody reviews a whole live project.
  const hideLocked = () => !!item.stream && visibility === "anyone";
  // A stream for members is never hidden, so it can't be opened to anyone later.
  const newHide = () => item.stream ? visibility === "anyone" : defaultHide(visibility);
  let hide = hideLocked() || (link?.hide ?? newHide());
  let busy = false;
  // What the link row says while a link is being made or sealed again; cleared when that ends.
  let making: string | null = null;
  const lifetime = new AbortController();
  const description = h("p", { class: "secret-share-muted" });
  const held = item.private ? h("p", { class: "made-before-hide" }) : null;
  const unsureOption = h("option", { value: "", disabled: "", hidden: "" }, "Choose who can watch");
  const anyoneOption = h("option", { value: "anyone" }, item.stream ? "Anyone with this link can watch" : "Anyone with this link can view");
  const select = h("select", { "aria-label": "Visibility" },
    anyoneOption,
    h("option", { value: "members" }, item.membersApart ? "Only you" : "Project members"));
  const status = h("p", { role: "status", "aria-atomic": "true", class: "secret-share-status" });
  const hiding = hideSensitiveControl((next) => change(visibility, next));
  const madeBefore = h("p", { class: "made-before-hide" }, MADE_BEFORE_HIDE);
  const makeAgain = button("Make link again", () => remake(), "btn make-link-again");
  const idsShown = h("div", { class: "ids-shown" }, h("p", {}, IDS_SHOWN), makeAgain);
  const address = h("input", { "aria-label": "Secret link", readonly: "", type: "url" });
  const noLink = h("span", { class: "secret-share-muted" }, "No link yet");
  const linkLabel = document.createTextNode("Create link");
  let linkIcon = icon(Link, 14);
  const linkButton = button([linkIcon, linkLabel], () => {
    if (link?.sending) {
      void writeClipboard(link.url).then(showCopied, () => { if (dialog.open) status.textContent = "Couldn't copy the link."; });
    } else if (link) {
      const url = link.url;
      void run("copying the link", "", "Couldn't copy the link.", async () => {
        await writeClipboard(url);
        showCopied();
      });
    } else {
      let give!: (url: string) => void;
      let stop!: (reason: Error) => void;
      const url = new Promise<string>((resolve, reject) => { give = resolve; stop = reject; });
      // Started inside the click, so the browser lets it finish once the link exists.
      const copied = writeClipboard(url).then(() => true, () => false);
      void run("creating a link", "", "Couldn't create the link.", async () => {
        await make((l) => {
          if (lifetime.signal.aborted) return stop(new Error("The dialog closed."));
          give(l.url);
          void copied.then((ok) => { if (ok) showCopied(); });
        });
        if (!await copied) status.textContent = "Link created. Couldn't copy it: press Copy link.";
      }, true).finally(() => stop(new Error("No link was made.")));
    }
  }, "btn primary link-action");
  const copy = (text: string, label: string, done: string) => {
    const control = button("Copy", () => void run("copying text", done, "Couldn't copy the text.", () => writeClipboard(text)), "btn");
    control.setAttribute("aria-label", label);
    return control;
  };
  // Each option opens to show exactly the text its Copy button writes; an empty one can't be copied.
  const option = (text: string, glyph: Icon, label: string, copyLabel: string, done: string, empty: string) => {
    const control = copy(text, copyLabel, done);
    const row = h("div", { class: "secret-share-copy" },
      h("details", {},
        h("summary", { class: "secret-share-label" }, icon(ChevronRight, 14), icon(glyph), label),
        text
          ? h("pre", { class: "secret-share-preview", role: "region", tabindex: "0", "aria-label": `${label} preview` }, text)
          : h("p", { class: "secret-share-muted" }, empty)),
      control);
    return { row, control, empty: !text };
  };
  const options = [
    item.textBlock === undefined ? null
      : option(item.textBlock, AlignLeft, "Share text block", "Copy text block", "Text block copied.", "No text in this item."),
    // Most messages have no headers: no row then, rather than one with nothing to copy.
    item.headers
      ? option(item.headers, List, "Copy all headers", "Copy headers", "Headers copied.", "") : null,
  ].filter(o => o !== null);
  const copies = options.length ? h("section", { class: "secret-share-copies" }, ...options.map(o => o.row)) : null;
  const emailLink = actions.emailLink?.bind(actions);
  const email = h("input", {
    type: "email", "aria-label": "Email address", placeholder: "name@example.com", required: "",
  });
  const send = h("button", { type: "submit", class: "btn" }, "Send link");
  const form = h("form", { class: "secret-share-field-row" }, email, send);
  const opens = h("p", { class: "secret-share-muted" }, item.stream ? "Opens a read-only view of the whole project, live" : item.thread ? THREAD_FOLLOWED : "Opens at this section");
  const setLiveAction = item.stream ? actions.setLive?.bind(actions) : undefined;
  const setLive = setLiveAction ? button("Set live", () => {
    const current = link;
    if (!current) return;
    void run("setting the live stream live", "Live stream is live again.", "Couldn't set the live stream live.", async () => {
      try {
        link = await setLiveAction(current, lifetime.signal);
      } catch (error) {
        if (!(error instanceof KnownLink)) throw error;
        link = error.link;
        if (!link) {
          visibility = defaultVisibility(item.stream);
          hide = newHide();
        }
        throw error.reason;
      }
    }, true);
  }, "btn secret-share-set-live") : null;
  const revoke = button(item.stream ? "Stop live stream" : "Revoke link", () => {
    if (!link || busy || !dialog.open) return;
    const forgets = !!link.other_server;
    confirmHeading.textContent = forgets ? "Forget this live stream?" : confirmTitle;
    confirmation.setAttribute("aria-label", confirmHeading.textContent);
    confirmText.textContent = forgets
      ? "Yoke can't stop it on its server. It is only forgotten on this Mac, and its link may work until the stream ends by itself."
      : confirmWords;
    confirmRevoke.textContent = forgets ? "Forget" : confirmLabel;
    confirmation.showModal();
    cancelRevoke.focus();
  }, "btn danger");
  const cancelRevoke = button("Cancel", closeConfirmation, "btn");
  const confirmLabel = item.stream ? "Stop" : "Revoke";
  const confirmRevoke = button(confirmLabel, () => {
    if (!confirmation.open) return;
    const current = link;
    closeConfirmation();
    if (!current) return;
    const [verb, done, failed] = item.stream
      ? ["stopping the live stream", current.other_server ? FORGOTTEN : "Live stream stopped.", "Couldn't stop the live stream."]
      : ["revoking the link", "Link revoked.", "Couldn't revoke the link."];
    void run(verb, done, failed, async () => {
      try {
        await actions.revokeLink(current, lifetime.signal);
      } catch (error) {
        link = { ...current, url: "", pending: "revoke" };
        throw error;
      }
      link = undefined;
      visibility = defaultVisibility(item.stream);
      hide = newHide();
    });
  }, "btn danger");
  const confirmTitle = item.stream ? "Stop this live stream?" : "Revoke this link?";
  const confirmWords = item.stream
    ? "Everyone watching loses it, and its link never opens again."
    : "Anyone who has it loses access.";
  const confirmHeading = h("h2", {}, confirmTitle);
  const confirmText = h("p", { class: "secret-share-muted" }, confirmWords);
  const confirmation = h("dialog", { class: "secret-share-dialog", "aria-label": confirmTitle },
    h("header", {}, confirmHeading, confirmText),
    h("footer", {}, h("div", {}, cancelRevoke, confirmRevoke)));
  const close = button("Close", () => finish(), "btn");
  const heading = item.stream ? "Live stream this project" : "Share a secret link";
  const dialog = h("dialog", { class: "secret-share-dialog", "aria-label": heading },
    h("header", {},
      h("h2", {}, heading),
      h("p", { class: "secret-share-item" }, item.title)),
    h("div", { class: "secret-share-body" },
      h("section", { class: "secret-share-access" },
        h("div", { class: "secret-share-access-row" },
          h("span", { class: "secret-share-label" }, icon(Shield), "Visibility"), select),
        held,
        description),
      h("section", { class: "secret-share-section" },
        h("h3", { class: "secret-share-label" }, icon(Link), item.stream ? "Live stream link" : "Share secret link"),
        h("div", { class: "secret-share-field-row" }, h("div", {}, address, noLink), linkButton),
        opens,
        setLive),
      copies,
      emailLink ? h("section", { class: "secret-share-section" },
        h("h3", { class: "secret-share-label" }, icon(Mail), "Share link via email"), form) : null),
    h("footer", {}, status, h("div", {}, revoke, close)), confirmation);
  const unsubscribe = onStop(finish);
  const unwatch = item.stopped?.watch(refresh);

  function closeConfirmation() {
    confirmation.close();
    revoke.focus();
  }

  /** Makes the item's link: `addressed` hears it as soon as it has an address, and it ends once the
   *  link opens. */
  async function make(addressed: (made: SecretShareLink) => void) {
    making = "Making the link…";
    refresh();
    const show = (made: SecretShareLink) => {
      link = made;
      visibility = made.visibility;
      hide = made.hide ?? hide;
      making = null;
      refresh();
    };
    const first = actions.addressLink && await actions.addressLink(visibility, hide, lifetime.signal);
    if (first) {
      show(first);
      addressed(first);
      if (!first.sending) return;
    }
    const made = await actions.createLink(visibility, hide, lifetime.signal);
    show(made);
    if (!first) addressed(made);
  }

  function showCopied() {
    if (!dialog.open) return;
    justCopied = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { justCopied = false; refresh(); }, LINK_COPIED_MS);
    refresh();
  }

  function finish() {
    confirmation.close();
    dialog.close();
    cleanup();
  }

  function cleanup() {
    if (lifetime.signal.aborted) return;
    clearTimeout(copiedTimer);
    opening.made?.(null);
    lifetime.abort();
    unsubscribe();
    unwatch?.();
    dialog.remove();
    // The browser gives focus back only to the element that had it, which a redraw may have replaced.
    if (opening.from && document.activeElement === document.body) focusAgain(opening.from);
  }

  function refresh() {
    // Unconfirmed, neither reads as chosen, so choosing either is a change.
    if (!streamUnsure()) unsureOption.remove();
    else if (unsureOption.parentElement !== select) select.prepend(unsureOption);
    select.value = streamUnsure() ? "" : visibility;
    // A stream made for members holds the project as it is: opening it to anyone takes a new one.
    const membersStream = !!item.stream && !!link && !link.hide;
    anyoneOption.disabled = membersStream;
    const why = link && item.stopped?.now();
    if (item.thread) opens.textContent = link && !link.follows ? THREAD_FIXED : why ? THREAD_STOPPED[why] : THREAD_FOLLOWED;
    // Not offered to members, who see everything in the app already: not greyed, not there. A link
    // sealed before it existed says so in its place: that it shows the original text now is what the
    // host needs to know, and Revoke below stops it.
    const before = !!link?.made_before && hideSensitiveShown(visibility);
    if (!hideSensitiveShown(visibility) || before) hiding.element.remove();
    else if (!hiding.element.isConnected) description.after(hiding.element);
    if (!before) madeBefore.remove();
    else if (!madeBefore.isConnected) description.after(madeBefore);
    const ids = !!link?.ids_shown && !link.pending && visibility === "anyone";
    if (!ids) idsShown.remove();
    else if (!idsShown.isConnected) hiding.element.after(idsShown);
    makeAgain.disabled = busy;
    if (held) held.textContent = privateWords(item.private!, !!link);
    hiding.input.checked = hide;
    hiding.input.disabled = busy || !!link?.pending || !!link?.sending || hideLocked() || (!!item.stream && !!link);
    const pending = link?.pending;
    const elsewhere = !!link?.other_server;
    if (item.stream) revoke.textContent = elsewhere ? "Forget live stream" : "Stop live stream";
    description.textContent = elsewhere
      ? "This live stream is on a server Yoke doesn't use, so Yoke can't change or stop it there."
      : pending === "revoke"
      ? item.stream
        ? "Stopping… The server hasn't confirmed yet, and Yoke keeps trying. Press Stop live stream to try now."
        : "Revocation is unconfirmed. Try Revoke link again."
      : pending === "visibility"
        ? item.stream
          ? "Who can watch is unconfirmed. Choose it again or stop the live stream."
          : "Link visibility is unconfirmed. Choose it again or revoke the link."
        : visibility === "members"
          ? item.membersApart
            ? item.stream
              ? "Only you can watch. This project's members joined it on another server, so they can't sign in to its links. To let them in, share the project again."
              : "Only you can open this item. This project's members joined it on another server, so they can't sign in to its links. To let them in, share the project again."
            : item.stream
              ? membersStream
                ? "Only signed-in project members can watch. To let anyone with the link watch, stop this live stream and start a new one."
                : "Only signed-in project members can watch."
              : "Only signed-in project members can open this item."
          : item.stream
            ? "Viewers watch the whole project as it happens and can't change anything. Sensitive data is always hidden."
            : "Viewers see only this item.";
    // A stream ends by itself 7 days after it starts, so a forgotten link can't show the project for good.
    if (item.stream) {
      const ends = link && pending !== "revoke" && link.ends_at !== undefined ? `. ${streamEnds(link.ends_at)}.` : "";
      opens.textContent = elsewhere
        ? `Opens a read-only view of the whole project${ends}`
        : link?.paused && pending !== "revoke"
        ? `Paused: viewers get nothing new. ${link.paused === "held" ? "Press Set live to set it live again" : "Yoke sets it live again once everything is resumed"}${ends}`
        : `Opens a read-only view of the whole project, live${ends}`;
    }
    address.value = pending ? "" : link?.url ?? "";
    address.hidden = !link || !!pending || !!making;
    noLink.textContent = making ?? "No link yet";
    noLink.hidden = !!link && !making;
    if (!link || pending) justCopied = false;
    const copied = justCopied;
    linkLabel.data = copied ? "Copied" : link ? "Copy link" : "Create link";
    if (linkButton.classList.contains("copied") !== copied) {
      const nextIcon = icon(copied ? Check : Link, 14);
      linkIcon.replaceWith(nextIcon);
      linkIcon = nextIcon;
      linkButton.classList.toggle("copied", copied);
    }
    // An address already given out can be copied while its item is on its way.
    const sending = !!link?.sending;
    select.disabled = busy || pending === "revoke" || sending || elsewhere;
    linkButton.disabled = (busy && !sending) || !!pending;
    for (const o of options) o.control.disabled = busy || o.empty;
    email.disabled = send.disabled = busy || !link || !!pending;
    revoke.disabled = busy || !link;
    if (setLive) {
      // Who can watch being unconfirmed doesn't change whether it can go live; a server that is
      // asked nothing does.
      setLive.hidden = link?.paused !== "held" || pending === "revoke" || elsewhere;
      setLive.disabled = busy;
    }
  }

  async function run(verb: string, success: string, failure: string, action: () => Promise<void>, connects = false) {
    if (busy || !dialog.open) return;
    if (connects && !connectionsRunning()) {
      status.textContent = connectionPauseReason(verb);
      refresh();
      return;
    }
    const focused = document.activeElement;
    busy = true;
    status.textContent = "";
    refresh();
    try {
      await action();
      if (dialog.open && success) status.textContent = success;
    } catch (error) {
      if (dialog.open && !(error instanceof Settled)) {
        const why = macReason(error) ?? failure;
        status.textContent = link?.sending ? `This link doesn't open yet. Yoke keeps trying. ${why}` : why;
      }
    } finally {
      busy = false;
      making = null;
      if (dialog.open) {
        refresh();
        if (focused instanceof HTMLElement && dialog.contains(focused)
          && (document.activeElement === document.body || document.activeElement === focused)) {
          (focused.matches(":disabled") ? linkButton : focused).focus({ preventScroll: true });
        }
      }
    }
  }

  /** Choose who can open the link and whether it hides sensitive data; a link already made changes
   *  on the Mac first. A message's link may come back as a new link. */
  function change(nextVisibility: SecretLinkVisibility, nextHide: boolean) {
    const current = link;
    if (nextVisibility === visibility && nextHide === hide && !streamUnsure()) return;
    const version = ++visibilityVersion;
    // Ticking Hide alone picks no audience: an older link's "anyone" may never have been a choice.
    const picked = nextVisibility !== visibility || streamUnsure();
    if (!current) {
      visibility = nextVisibility;
      hide = nextHide;
      if (picked) rememberVisibility(nextVisibility, version, item.stream);
      // A stream's Hide is locked, not picked, so it never changes the one picked for items.
      if (!item.stream && hideSensitiveShown(nextVisibility)) rememberHide(nextVisibility, nextHide);
      refresh();
      return;
    }
    // Kept even if this is refused or never confirmed: the next stream mustn't start wider than was last asked.
    if (item.stream && nextVisibility === "members") rememberVisibility("members", version, true);
    const success = nextVisibility === visibility ? "Link updated." : "Visibility updated.";
    void run("changing link visibility", success, "Couldn't change link visibility.", async () => {
      making = "Updating the link…";
      refresh();
      try {
        link = await actions.setVisibility(current, nextVisibility, nextHide, lifetime.signal);
      } catch (error) {
        if (!(error instanceof KnownLink)) {
          link = { ...current, url: "", pending: "visibility" };
          throw error;
        }
        link = error.link;
        visibility = link?.visibility ?? defaultVisibility(item.stream);
        hide = link ? link.hide ?? hide : newHide();
        throw error.reason;
      }
      visibility = link.visibility;
      hide = link.hide ?? nextHide;
      if (picked) rememberVisibility(visibility, version, item.stream);
      if (!item.stream && hideSensitiveShown(visibility)) rememberHide(visibility, hide);
      // A stream keeps its link, which an unconfirmed one was only shown without.
      if (!item.stream && link.url !== current.url && dialog.open) {
        status.textContent = "Made a new link for this. The old one no longer opens.";
        throw new Settled();
      }
    }, true);
  }
  /** Makes a message link that still shows ids again for the audience it has, ids hidden. */
  function remake() {
    const current = link;
    if (!current?.ids_shown || current.pending) return Promise.resolve();
    return run("making the link again", "", "Couldn't make the link again.", async () => {
      making = "Making the link again…";
      refresh();
      try {
        link = await actions.setVisibility(current, current.visibility, current.hide ?? true, lifetime.signal);
      } catch (error) {
        link = { ...current, url: "", pending: "visibility" };
        throw error;
      }
      visibility = link.visibility;
      hide = link.hide ?? hide;
      if (dialog.open) {
        status.textContent = "Made a new link with task, epic and PR numbers hidden. The old one no longer opens.";
        throw new Settled();
      }
    }, true);
  }
  select.addEventListener("change", () => {
    const next = select.value === "members" ? "members" : "anyone";
    if (next === visibility && !streamUnsure()) return;
    // Opening to outsiders takes the host's last Hide for them; members never need one. A stream
    // for anyone always hides, and one already made keeps the Hide it was made with.
    const nextHide = item.stream ? (link ? hide : next === "anyone") : hideSensitiveShown(next) ? defaultHide(next) : hide;
    change(next, nextHide);
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const current = link;
    if (!emailLink || !current || !email.checkValidity()) return;
    const recipient = email.value.trim();
    void run("emailing the link", "Link sent.", "Couldn't send the link.", async () => {
      await emailLink(current, recipient, lifetime.signal);
      if (dialog.open) email.value = "";
    }, true);
  });
  confirmation.addEventListener("cancel", (event) => { event.preventDefault(); closeConfirmation(); });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); finish(); });
  dialog.addEventListener("close", cleanup, { once: true });
  refresh();
  document.body.append(dialog);
  dialog.showModal();
  void opening.copied?.then((copied) => {
    if (copied) showCopied();
    else if (dialog.open && link && !link.pending && !busy && !status.textContent) status.textContent = "Couldn't copy the link. Press Copy link.";
  });
  // Once closed, the dialog has already said there is no link: one made after that is never handed on.
  let handed = false;
  const hand = () => {
    if (lifetime.signal.aborted || handed) return;
    handed = true;
    opening.made?.(link && !link.pending ? link.url : null);
  };
  if (opening.again && link?.ids_shown) void remake().finally(hand);
  else if (opening.create && !link) {
    void run("creating a link", "", "Couldn't create the link.", () => make(hand), true).finally(hand);
  } else {
    hand();
    // Its item didn't go when the link was made: try now, as the person is looking at it.
    if (link?.sending) void run("creating a link", "", "Couldn't create the link.", () => make(() => {}), true);
  }
  return dialog;
}
