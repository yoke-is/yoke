import { browserGuest } from "../platform";
import { call } from "../app";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { isGuestIn } from "../role";
import { closeX } from "./closeX";
import { dismissible } from "./dismiss";
import "./projectDialog.css";

/** Where a project's memories go when that isn't this Mac: Postgres, or the Memory Stack an earlier
 *  version connected, with the way back to local ones from the hosted service. */
export function memoryStorage(p: Project, change: (apply: () => Promise<void>) => Promise<void>) {
  if (browserGuest || isGuestIn(p.id)) return null;
  const elsewhere = { memorystack: "self-hosted MemoryStack", postgres: "Postgres" }[p.storage?.memories as string];
  if (elsewhere) return h("div", {class:"board-tracker"}, `Saved memories in ${elsewhere}`);
  if (p.storage?.memories !== "memorycloud") return null;
  const manage = () => {
    const modal = h("dialog", { class:"project-dialog", "aria-label":"Project memory" });
    const status = h("p", { role:"status" });
    const source = h("select", { "aria-label":"Local memory storage" }, h("option", {value:"beads"}, "Beads"), h("option", {value:"markdown"}, "Markdown"));
    const confirm = button("Use local memories", async () => {
      confirm.disabled = source.disabled = true;
      status.textContent = "Checking project storage…";
      try {
        await change(() => call<void>("change_memory_provider", {id:p.id,provider:"memorycloud",choice:{provider:source.value}}));
        modal.close();
      } catch (e) {
        status.textContent = (e as UiError).message || "Couldn’t update project memory.";
      } finally {
        confirm.disabled = source.disabled = false;
      }
    }, "primary");
    modal.append(closeX(() => modal.close()), h("h2", {}, `Memory for ${p.name}`),
      h("p", {}, "Disconnect Memory Stack and reopen local memories. The hosted records stay in place, and Memory Stack can’t be connected again."),
      source, h("p", {}, `Memory Stack project · yoke-${p.id}`),
      h("div", { class:"project-dialog-actions" }, confirm), status);
    modal.addEventListener("close", () => modal.remove());
    dismissible(modal, { close: () => modal.close() });
    document.body.append(modal);
    modal.showModal();
  };
  return h("div", {class:"board-tracker"}, "Saved memories in Memory Stack", button("Use local memories", manage, "link"));
}
