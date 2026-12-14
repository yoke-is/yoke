// Memory references show a compact id while retaining the complete storage key as their destination.
import { button, h } from "../dom";
import { splitMemoryKeys } from "../memoryLogic";
import { memoryDetail, memoryId, type MemoryIdentity } from "../memoryIdLogic";
import { icon, MemoryIcon } from "./icons";

export interface MemoryPillDetail {
  project: string;
  source?: MemoryIdentity["source"];
  text?: string;
  trail?: string | null;
}

export function memoryPill(key: string, show: ((key: string) => void) | undefined, detail: MemoryPillDetail): HTMLElement {
  const identity: MemoryIdentity = { project: detail.project, source: detail.source ?? "saved", storageId: key };
  const label = memoryId(identity);
  const parts = [icon(MemoryIcon, 13), label];
  const pill = show ? button(parts, () => show(key), "chip mem-pill") : h("span", { class: "chip mem-pill" }, ...parts);
  pill.dataset.memoryKey = key;
  if (show) pill.setAttribute("aria-label", `Open memory ${label} in Memory`);
  pill.title = [memoryDetail(identity, detail.text ?? ""), detail.trail, show ? "Open in Memory." : null].filter(Boolean).join("\n");
  pill.addEventListener("pointerdown", (e) => e.stopPropagation());
  pill.addEventListener("click", (e) => e.stopPropagation());
  return pill;
}

export function memoryReferences(text: string, show: ((key: string) => void) | undefined, decorate: (text: string) => (HTMLElement | string)[], project: string): (HTMLElement | string)[] {
  return splitMemoryKeys(text).flatMap((run) => run.key ? [memoryPill(run.key, show, { project })] : decorate(run.text));
}
