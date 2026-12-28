// The X in a dialog's top-right corner that closes it, alongside Escape and a click outside.
import { X } from "lucide";
import { focusKeyed } from "../dom";
import { iconButton } from "./icons";

/** Keyed, so a redraw that builds the dialog anew leaves focus on it. */
export function closeX(onClose: () => void): HTMLButtonElement {
  return focusKeyed(iconButton(X, "Close", onClose, "dialog-x"), "dialog-x");
}
