import { AlignLeft, Check, ChevronRight, Link, List, Mail, MessageSquareText, Shield } from "lucide";
import { button, h } from "../dom";
import { connectionPauseReason, connectionsRunning, onStop } from "../stopSignal";
import { LINK_COPIED_MS, writeClipboard } from "./copyButton";
import { icon, type Icon } from "./icons";
import "./secretShare.css";

export type SecretLinkVisibility = "anyone" | "members";

export type SecretShareLink = Readonly<{
  url: string;
  visibility: SecretLinkVisibility;
  pending?: "visibility" | "revoke";
  /** The link's card shows who sent the item and its opening words: as last asked, when unconfirmed. */
  preview?: boolean;
  preview_unconfirmed?: boolean;
}>;

/** An item's copy options appear only when given: a message has them, tasks and epics share just the link. */
export type SecretShareItem = {
  title: string;
  textBlock?: string;
  headers?: string;
  link?: SecretShareLink;
  /** The project's links live in a room only its owner is in (its own room is on another relay,
   *  such as the test server), so a members-only link opens for the owner alone. */
  membersApart?: boolean;
};

/** Actions bound to the selected item. Observe cancellation before starting new work.
 * A link already committed must remain discoverable when the item is reopened. */
export type SecretShareActions = {
  createLink(visibility: SecretLinkVisibility, signal: AbortSignal): Promise<SecretShareLink>;
  setVisibility(link: SecretShareLink, visibility: SecretLinkVisibility, signal: AbortSignal): Promise<SecretShareLink>;
  /** Only for an item whose link can show a preview when pasted: a message. */
  setPreview?(link: SecretShareLink, on: boolean, signal: AbortSignal): Promise<SecretShareLink>;
  emailLink?(link: SecretShareLink, recipient: string, signal: AbortSignal): Promise<void>;
  revokeLink(link: SecretShareLink, signal: AbortSignal): Promise<void>;
};

const visibilityKey = "yoke.secret-share.visibility";
let visibilityVersion = 0;
let rememberedVersion = 0;

export function defaultVisibility(): SecretLinkVisibility {
  try { return localStorage.getItem(visibilityKey) === "members" ? "members" : "anyone"; }
  catch { return "anyone"; }
}

function rememberVisibility(visibility: SecretLinkVisibility, version: number) {
  // A confirmed change can return after the person makes a newer choice in another dialog.
  if (version < rememberedVersion) return;
  rememberedVersion = version;
  try { localStorage.setItem(visibilityKey, visibility); } catch { /* storage may be unavailable */ }
}

/** How the dialog opens. With `create`, it makes the item's link at once when there is none. `made`
 *  hears the address of the link it opened with or made, or null when there is none; `copied` settles
 *  true once that address is on the clipboard. */
export type SecretShareOpening = { create?: boolean; made?: (url: string | null) => void; copied?: Promise<boolean> };

export function openSecretShare(item: SecretShareItem, actions: SecretShareActions, opening: SecretShareOpening = {}): HTMLDialogElement {
  let link = item.link;
  let justCopied = false;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  let visibility = link?.visibility ?? defaultVisibility();
  let busy = false;
  const lifetime = new AbortController();
  const description = h("p", { class: "secret-share-muted" });
  const select = h("select", { "aria-label": "Visibility" },
    h("option", { value: "anyone" }, "Anyone with this link can view"),
    h("option", { value: "members" }, item.membersApart ? "Only you" : "Project members"));
  const status = h("p", { role: "status", "aria-atomic": "true", class: "secret-share-status" });
  const setPreview = actions.setPreview?.bind(actions);
  const previewSwitch = h("input", {
    type: "checkbox", role: "switch", class: "secret-share-preview-switch", "aria-describedby": "secret-share-preview-help",
  });
  const previewHelp = h("p", { class: "secret-share-muted", id: "secret-share-preview-help" });
  const address = h("input", { "aria-label": "Secret link", readonly: "", type: "url" });
  const noLink = h("span", { class: "secret-share-muted" }, "No link yet");
  const linkLabel = document.createTextNode("Create link");
  let linkIcon = icon(Link, 14);
  const linkButton = button([linkIcon, linkLabel], () => {
    if (link) {
      const url = link.url;
      void run("copying the link", "", "Couldn't copy the link.", async () => {
        await writeClipboard(url);
        showCopied();
      });
    } else {
      void run("creating a link", "", "Couldn't create the link.", async () => {
        const made = actions.createLink(visibility, lifetime.signal);
        // Started inside the click, so the browser lets it finish once the link exists.
        const copied = writeClipboard(made.then((l) => {
          if (lifetime.signal.aborted) throw new Error("The dialog closed.");
          return l.url;
        })).then(() => true, () => false);
        link = await made;
        visibility = link.visibility;
        if (await copied) showCopied();
        else status.textContent = "Link created. Couldn't copy it: press Copy link.";
      }, true);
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
    item.headers === undefined ? null
      : option(item.headers, List, "Copy all headers", "Copy headers", "Headers copied.", "No headers in this item."),
  ].filter(o => o !== null);
  const copies = options.length ? h("section", { class: "secret-share-copies" }, ...options.map(o => o.row)) : null;
  const emailLink = actions.emailLink?.bind(actions);
  const email = h("input", {
    type: "email", "aria-label": "Email address", placeholder: "name@example.com", required: "",
  });
  const send = h("button", { type: "submit", class: "btn" }, "Send link");
  const form = h("form", { class: "secret-share-field-row" }, email, send);
  const revoke = button("Revoke link", () => {
    if (!link || busy || !dialog.open) return;
    confirmation.showModal();
    cancelRevoke.focus();
  }, "btn danger");
  const cancelRevoke = button("Cancel", closeConfirmation, "btn");
  const confirmRevoke = button("Revoke", () => {
    if (!confirmation.open) return;
    const current = link;
    closeConfirmation();
    if (!current) return;
    void run("revoking the link", "Link revoked.", "Couldn't revoke the link.", async () => {
      try {
        await actions.revokeLink(current, lifetime.signal);
      } catch (error) {
        link = { ...current, url: "", pending: "revoke" };
        throw error;
      }
      link = undefined;
      visibility = defaultVisibility();
    });
  }, "btn danger");
  const confirmation = h("dialog", { class: "secret-share-dialog", "aria-label": "Revoke this link?" },
    h("header", {}, h("h2", {}, "Revoke this link?"), h("p", { class: "secret-share-muted" }, "Anyone who has it loses access.")),
    h("footer", {}, h("div", {}, cancelRevoke, confirmRevoke)));
  const close = button("Close", () => finish(), "btn");
  const dialog = h("dialog", { class: "secret-share-dialog", "aria-label": "Share a secret link" },
    h("header", {},
      h("h2", {}, "Share a secret link"),
      h("p", { class: "secret-share-item" }, item.title)),
    h("div", { class: "secret-share-body" },
      h("section", { class: "secret-share-access" },
        h("div", { class: "secret-share-access-row" },
          h("span", { class: "secret-share-label" }, icon(Shield), "Visibility"), select),
        description),
      h("section", { class: "secret-share-section" },
        h("h3", { class: "secret-share-label" }, icon(Link), "Share secret link"),
        h("div", { class: "secret-share-field-row" }, h("div", {}, address, noLink), linkButton),
        h("p", { class: "secret-share-muted" }, "Opens at this section")),
      setPreview ? h("section", { class: "secret-share-section" },
        h("label", { class: "secret-share-preview-row" },
          h("span", { class: "secret-share-label" }, icon(MessageSquareText), "Show a preview when pasted"), previewSwitch),
        previewHelp) : null,
      copies,
      emailLink ? h("section", { class: "secret-share-section" },
        h("h3", { class: "secret-share-label" }, icon(Mail), "Share link via email"), form) : null),
    h("footer", {}, status, h("div", {}, revoke, close)), confirmation);
  const unsubscribe = onStop(finish);

  function closeConfirmation() {
    confirmation.close();
    revoke.focus();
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
    dialog.remove();
  }

  function refresh() {
    select.value = visibility;
    const pending = link?.pending;
    description.textContent = pending === "revoke"
      ? "Revocation is unconfirmed. Try Revoke link again."
      : pending === "visibility"
        ? "Link visibility is unconfirmed. Choose it again or revoke the link."
        : visibility === "members"
          ? item.membersApart
            ? "Only you can open this item. This project's members joined it on another server, so they can't sign in to its links. To let them in, share the project again."
            : "Only signed-in project members can open this item."
          : "Viewers see only this item.";
    address.value = pending ? "" : link?.url ?? "";
    address.hidden = !link || !!pending;
    noLink.hidden = !!link;
    if (!link || pending) justCopied = false;
    const copied = justCopied;
    linkLabel.data = copied ? "Copied" : link ? "Copy link" : "Create link";
    if (linkButton.classList.contains("copied") !== copied) {
      const nextIcon = icon(copied ? Check : Link, 14);
      linkIcon.replaceWith(nextIcon);
      linkIcon = nextIcon;
      linkButton.classList.toggle("copied", copied);
    }
    const previewOn = !!link?.preview;
    previewSwitch.checked = previewOn;
    previewSwitch.disabled = busy || !link || !!pending;
    previewHelp.textContent = !link
      ? "Off. Once the link exists, you can let its card show who sent this and its first words."
      : link.preview_unconfirmed
        ? "The preview change is unconfirmed. Turn it on or off again."
        : previewOn
          ? "On. The link's card shows the sender's name and the first 140 characters, with sensitive data hidden. Yoke's server keeps them unencrypted, and anyone who sees the link can read them, whatever its visibility."
          : "Off. The link's card says only that something was shared on Yoke. Nothing of this item is sent unencrypted.";
    select.disabled = busy || pending === "revoke";
    linkButton.disabled = busy || !!pending;
    for (const o of options) o.control.disabled = busy || o.empty;
    email.disabled = send.disabled = busy || !link || !!pending;
    revoke.disabled = busy || !link;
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
    } catch {
      if (dialog.open) status.textContent = failure;
    } finally {
      busy = false;
      if (dialog.open) {
        refresh();
        if (focused instanceof HTMLElement && dialog.contains(focused)
          && (document.activeElement === document.body || document.activeElement === focused)) {
          (focused.matches(":disabled") ? linkButton : focused).focus({ preventScroll: true });
        }
      }
    }
  }

  select.addEventListener("change", () => {
    const next = select.value === "members" ? "members" : "anyone";
    const current = link;
    if (next === visibility) return;
    const version = ++visibilityVersion;
    if (!current) {
      visibility = next;
      rememberVisibility(next, version);
      refresh();
      return;
    }
    void run("changing link visibility", "Visibility updated.", "Couldn't change link visibility.", async () => {
      try {
        link = await actions.setVisibility(current, next, lifetime.signal);
      } catch (error) {
        link = { ...current, url: "", pending: "visibility" };
        throw error;
      }
      visibility = link.visibility;
      rememberVisibility(visibility, version);
    }, true);
  });
  previewSwitch.addEventListener("change", () => {
    const current = link;
    const on = previewSwitch.checked;
    if (!setPreview || !current) return;
    void run(on ? "turning on the preview" : "turning off the preview", on ? "Preview on." : "Preview off.",
      on ? "Couldn't turn on the preview." : "Couldn't turn off the preview.", async () => {
        try {
          link = await setPreview(current, on, lifetime.signal);
        } catch (error) {
          link = { ...current, preview: on, preview_unconfirmed: true };
          throw error;
        }
      }, true);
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
  const hand = () => { if (!lifetime.signal.aborted) opening.made?.(link && !link.pending ? link.url : null); };
  if (opening.create && !link) {
    void run("creating a link", "", "Couldn't create the link.", async () => {
      link = await actions.createLink(visibility, lifetime.signal);
      visibility = link.visibility;
    }, true).finally(hand);
  } else hand();
  return dialog;
}
