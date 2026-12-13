// Memory references retain their complete storage key behind a compact display identifier.
import { button, h } from "../dom";
import { splitMemoryKeys } from "../memoryLogic";
import { memoryDetail, memoryId, type MemoryIdentity } from "../memoryIdLogic";
import { icon, MemoryIcon } from "./icons";

export interface MemoryPillDetail {
  project: string;
  storageKey?: string;
  source?: MemoryIdentity["source"];
  text?: string;
  trail?: string | null;
}

export function memoryPill(key: string, show: ((key: string) => void) | undefined, detail: MemoryPillDetail): HTMLElement {
  const identity: MemoryIdentity = { project: detail.project, source: detail.source ?? "saved", storageId: detail.storageKey ?? key };
  const label = memoryId(identity);
  const parts = [icon(MemoryIcon, 13), label];
  const pill = show ? button(parts, () => show(identity.storageId), "chip mem-pill") : h("span", { class: "chip mem-pill" }, ...parts);
  pill.dataset.memoryKey = identity.storageId;
  if (show) pill.setAttribute("aria-label", `Open memory ${label} in Memory`);
  pill.title = [memoryDetail(identity, detail.text ?? ""), detail.trail, show ? "Open in Memory." : null].filter(Boolean).join("\n");
  pill.addEventListener("pointerdown", (e) => e.stopPropagation());
  pill.addEventListener("click", (e) => e.stopPropagation());
  return pill;
}

export function memoryReferences(text: string, show: ((key: string) => void) | undefined, decorate: (text: string) => (HTMLElement | string)[], detail: (key: string) => MemoryPillDetail): (HTMLElement | string)[] {
  return splitMemoryKeys(text, (key) => !!detail(key).storageKey).flatMap((run) => run.key ? [memoryPill(run.key, show, detail(run.key))] : decorate(run.text));
}
