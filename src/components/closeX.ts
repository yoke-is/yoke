// The X in a dialog's top-right corner that closes it, alongside Escape and a click outside.
import { X } from "lucide";
import { leaveAround } from "./dismiss";
import { iconButton } from "./icons";

/** Leaves the dialog it is in as Escape does, asking first when that loses something. `onClose` is for
 *  a card or question that isn't a dismissible() dialog. */
export function closeX(onClose?: () => void): HTMLButtonElement {
  const x: HTMLButtonElement = iconButton(X, "Close", () => (onClose ? onClose() : leaveAround(x)), "dialog-x");
  return x;
}
