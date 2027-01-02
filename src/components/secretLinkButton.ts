import { Check, Link } from "lucide";
import { render } from "../app";
import { button } from "../dom";
import { LINK_COPIED_MS } from "./copyButton";
import { roleIn } from "../role";
import { maskUrl } from "./icons";

document.documentElement.style.setProperty("--secret-link-icon", maskUrl(Link));
document.documentElement.style.setProperty("--secret-link-copied-icon", maskUrl(Check));

// The shared text keeps image captions without including local references or image bytes.
const EMBEDDED_IMAGE = /!\[([^\]\r\n]*)\]\((?:data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]+={0,2}|yoke-image:[A-Za-z0-9]+(?:\.\d+)+)\)/gi;

/** An item's words as its link holds them. */
export const linkText = (text: string): string =>
  text.replace(EMBEDDED_IMAGE, (_image, caption: string) => `[Image: ${caption || "image"}]`).trim();

/** Only the selected item and its canonical navigation key. */
export type SecretLinkTarget = {
  project: string;
  kind: "message" | "task" | "epic";
  id: string;
  title: string;
  text: string;
  /** Who sent a message, for its link's card when the host turns its preview on. */
  author?: string;
  /** A thread's: the messages the link will hold, and its name, each as `private_lines` in channels.rs
   *  lists it (the name by its first message's id when the host gave it). */
  lines?: string[]; named?: string;
};

export type SecretItemPublisher = {
  canShare(project: string): boolean;
  /** Resolves true once the item's link is on the clipboard. With `again`, the dialog makes a link
   *  that still shows ids again at once, and copies nothing. */
  open(target: SecretLinkTarget, opener: HTMLButtonElement, again?: boolean): Promise<boolean> | void;
};

let publisher: SecretItemPublisher | undefined;
/** The focus key of the link button whose next press makes its link again (`pressToMakeAgain`). */
let again: string | null = null;

/** Presses a message's link button so its Share dialog makes the link again, from the words it reads. */
export function pressToMakeAgain(control: HTMLButtonElement) {
  again = control.dataset.focusKey ?? null;
  control.click();
  again = null;
}

/** The publisher checks room ownership and opens the dialog for the chosen item. */
export function registerSecretItemPublisher(next: SecretItemPublisher): void {
  publisher = next;
  render();
}

export function canShareSecretItem(project: string): boolean {
  return roleIn(project) === "host" && publisher?.canShare(project) === true;
}

export function secretLinkButton(
  project: string,
  read: () => Omit<SecretLinkTarget, "project">,
  className = "secret-link-button",
  tip: "title" | "styled" = "title",
): HTMLButtonElement | null {
  if (!canShareSecretItem(project)) return null;
  let copiedTimer: ReturnType<typeof setTimeout> | undefined;
  const label = (copied: boolean) => {
    const words = copied ? "Link copied" : "Secret link";
    control.classList.toggle("copied", copied);
    control.setAttribute("aria-label", words);
    // "styled" draws the dark hover tip the chat's row tools share, from data-tip.
    if (tip === "styled") control.dataset.tip = words;
    else control.title = words;
  };
  const control = button([], () => {
    // A kept row can outlive changes to the publisher or access to the room.
    const current = publisher;
    if (roleIn(project) !== "host" || !current?.canShare(project)) return;
    const target = read();
    const text = linkText(target.text);
    const remake = again !== null && again === control.dataset.focusKey;
    const item = { ...target, text, project };
    void Promise.resolve(remake ? current.open(item, control, true) : current.open(item, control)).then((copied) => {
      if (!copied) return;
      clearTimeout(copiedTimer);
      label(true);
      copiedTimer = setTimeout(() => label(false), LINK_COPIED_MS);
    });
  }, className);
  label(false);
  return control;
}
