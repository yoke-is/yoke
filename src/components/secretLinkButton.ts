import { Link } from "lucide";
import { render } from "../app";
import { button } from "../dom";
import { roleIn } from "../role";
import { maskUrl } from "./icons";

document.documentElement.style.setProperty("--secret-link-icon", maskUrl(Link));

// The shared text keeps image captions without including local references or image bytes.
const EMBEDDED_IMAGE = /!\[([^\]\r\n]*)\]\((?:data:image\/[\w.+-]+;base64,[A-Za-z0-9+/]+={0,2}|yoke-image:[A-Za-z0-9]+(?:\.\d+)+)\)/gi;

/** Only the selected item and its canonical navigation key. */
export type SecretLinkTarget = {
  project: string;
  kind: "message" | "task" | "epic";
  id: string;
  title: string;
  text: string;
};

export type SecretItemPublisher = {
  canShare(project: string): boolean;
  open(target: SecretLinkTarget, opener: HTMLButtonElement): void;
};

let publisher: SecretItemPublisher | undefined;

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
  const control = button([], () => {
    // A kept row can outlive changes to the publisher or access to the room.
    const current = publisher;
    if (roleIn(project) !== "host" || !current?.canShare(project)) return;
    const target = read();
    const text = target.text.replace(EMBEDDED_IMAGE, (_image, caption: string) => `[Image: ${caption || "image"}]`).trim();
    current.open({ ...target, text, project }, control);
  }, className);
  control.setAttribute("aria-label", "Secret link");
  // "styled" draws the dark hover tip the chat's row tools share, from data-tip.
  if (tip === "styled") control.dataset.tip = "Secret link";
  else control.title = "Secret link";
  return control;
}
