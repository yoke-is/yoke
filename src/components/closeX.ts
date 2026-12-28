// The X in a dialog's top-right corner that closes it, alongside Escape and a click outside.
import { X } from "lucide";
import { iconButton } from "./icons";

export function closeX(onClose: () => void): HTMLButtonElement {
  return iconButton(X, "Close", onClose, "dialog-x");
}
