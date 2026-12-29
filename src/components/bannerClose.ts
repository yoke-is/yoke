// A banner's close control. A closed banner stays hidden, across reloads, until what it says
// changes: each banner names a slot and the message it shows there, and only that message is hidden.
import { X } from "lucide";
import { render } from "../app";
import { iconButton } from "./icons";

const STORE = "yoke.dismissed-banners";
/** What was closed in this window, for when local storage can't be read or written. */
const closed = new Map<string, string>();

function saved(): Record<string, string> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(STORE) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/** Whether the person closed `slot` while it showed `message`, or one that `same` counts as it. */
export function isClosed(slot: string, message: string, same = (was: string, now: string) => was === now): boolean {
  return [closed.get(slot), saved()[slot]].some((was) => was !== undefined && same(was, message));
}

/** The message `slot` was closed at, if it was. */
export function closedAs(slot: string): string | undefined {
  return closed.get(slot) ?? saved()[slot];
}

/** Hide `slot` until it shows something other than `message`. */
export function closeBanner(slot: string, message: string): void {
  closed.set(slot, message);
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...saved(), [slot]: message }));
  } catch {
    /* still closed in this window */
  }
}

/** `slot` was seen clear: the next time it has something to say, it shows again. */
export function forgetBanner(slot: string): void {
  closed.delete(slot);
  const { [slot]: was, ...rest } = saved();
  if (was === undefined) return;
  try {
    localStorage.setItem(STORE, JSON.stringify(rest));
  } catch {
    /* forgotten in this window only: after a reload it stays closed until seen clear again */
  }
}

/** The x that closes `slot` while it shows `message`. */
export function closeControl(slot: string, message: string, label: string): HTMLButtonElement {
  return iconButton(X, label, () => {
    closeBanner(slot, message);
    render();
  }, "banner-close");
}

/** Tests only: forget what this window closed. */
export function resetClosedBanners(): void {
  closed.clear();
}
