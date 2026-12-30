// People's photos. The window loads no remote pictures, so Rust reads each one and hands it over
// as a `data:` address. Until one is here, a person shows as their letters.

import { call, render } from "./app";
import { h, img } from "./dom";
import { spelled } from "./spelledName";
import { SOON } from "./renderSoon";

/** How long a photo that couldn't be read waits before it is asked for again. */
export const PHOTO_RETRY_MS = 60_000;

export interface Picture {
  /** The picture as a `data:` address, null when there is none, undefined until it has been read. */
  now(): string | null | undefined;
  /** Whether the last read failed. */
  failed(): boolean;
  /** Ask again now, however recently it failed. */
  again(): void;
  /** What it is from here on, without asking. */
  set(src: string | null): void;
}

/** One picture: `ask` runs when it is first drawn, and again only after it fails. */
export function picture(ask: () => Promise<string | null>): Picture {
  let src: string | null | undefined;
  let failedAt: number | null = null;
  /** The read that is out; one that `set` overtook finds itself no longer this and is dropped. */
  let asking: object | null = null;
  async function read() {
    if (asking) return;
    const mine = (asking = {});
    const got = await ask().then((x) => x ?? null, () => undefined);
    if (asking !== mine) return;
    asking = null;
    src = got;
    failedAt = got === undefined ? Date.now() : null;
    render(SOON);
  }
  return {
    now() {
      if (src === undefined && Date.now() - (failedAt ?? -Infinity) >= PHOTO_RETRY_MS) void read();
      return src;
    },
    failed: () => failedAt !== null,
    again() {
      if (src === undefined) void read();
    },
    set(to) {
      asking = failedAt = null;
      src = to;
    },
  };
}

const members = new Map<string, Picture>();

/** A room member's photo, from the address the relay gave for it; null until it can be shown. */
export function photoAt(address: string | null | undefined): string | null {
  if (!address) return null;
  let p = members.get(address);
  if (!p) {
    p = picture(async () => {
      const src = await call<string | null>("person_photo", { photo: address });
      if (!src) throw new Error("unreadable photo");
      return src;
    });
    members.set(address, p);
  }
  return p.now() ?? null;
}

/** What goes inside a round avatar: the photo, or `letters` without one or when it won't draw. */
function face(photo: string | null | undefined, letters: string): HTMLElement | string {
  if (!photo) return letters;
  const el = img(photo, "face");
  el.addEventListener("error", () => el.replaceWith(letters));
  return el;
}

/** `el` with its person's colour (ringLogic.ts) as a ring around it; as it was without one. */
function ringed(el: HTMLElement, ring: string | null | undefined): HTMLElement {
  if (ring) {
    el.classList.add("ringed");
    el.style.setProperty("--ring", ring);
  }
  return el;
}

/** An avatar with one letter: a person's photo, or their name's first character. */
export function avatar(name: string, photo: string | null | undefined, ring?: string | null): HTMLElement {
  const first = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(name)[Symbol.iterator]().next().value?.segment;
  return ringed(h("span", { class: "avatar", "aria-hidden": "true" }, face(photo, (first ?? "?").toUpperCase())), ring);
}

/** A project member's avatar, with who it is on hover and for a screen reader (`label`). Beside
 *  their name it needs no words of its own: `label` is null there. `ring` is their colour. */
export function memberAvatar(letters: string, name: string, photo?: string | null, label: string | null = name, ring?: string | null): HTMLElement {
  const words: Record<string, string> = label === null ? { "aria-hidden": "true" } : { title: spelled(name), role: "img", "aria-label": spelled(label) };
  return ringed(h("span", { class: "member-avatar", ...words }, face(photo, letters)), ring);
}
