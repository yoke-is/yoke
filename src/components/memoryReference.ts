// Memory references share a label while retaining the complete storage key as their destination.
import { button, h } from "../dom";
import { splitMemoryKeys } from "../memoryLogic";
import { icon, MemoryIcon } from "./icons";

export function memoryPill(key: string, show?: (key: string) => void): HTMLElement {
  const parts = [icon(MemoryIcon, 13), `mem-${key}`];
  const pill = show ? button(parts, () => show(key), "chip mem-pill") : h("span", { class: "chip mem-pill" }, ...parts);
  if (show) pill.setAttribute("aria-label", `Open memory mem-${key} in Memory`);
  pill.title = `Memory mem-${key}${show ? ". Open in Memory." : ""}`;
  pill.addEventListener("pointerdown", (e) => e.stopPropagation());
  pill.addEventListener("click", (e) => e.stopPropagation());
  return pill;
}

export function memoryReferences(text: string, show?: (key: string) => void, decorate: (text: string) => (HTMLElement | string)[] = (t) => [t]): (HTMLElement | string)[] {
  return splitMemoryKeys(text).flatMap((run) => run.key ? [memoryPill(run.key, show)] : decorate(run.text));
}
