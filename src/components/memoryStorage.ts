import { browserGuest } from "../platform";
import { call } from "../app";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { isGuestIn } from "../role";
import { closeX } from "./closeX";
import { dismissible } from "./dismiss";
import "./projectRegistry.css";

export function memoryStorage(p: Project, change: (apply: () => Promise<void>) => Promise<void>) {
  if (browserGuest || isGuestIn(p.id)) return null;
  const current = p.storage?.memories ?? "beads";
  const label = { beads: "Beads", markdown: "Markdown", postgres: "Postgres", memorystack: "Self-hosted MemoryStack", memorycloud: "Memory Stack" }[current];
  const manage = () => {
    const cloud = current === "memorycloud";
    const modal = h("dialog", { class:"project-registry", "aria-label":"Project memory" });
    const status = h("p", { role:"status" });
    const key = h("input", {type:"password", autocomplete:"off", spellcheck:"false", "aria-label":"Memory Stack API key"});
    const confirm = button(cloud ? "Use local memories" : "Connect Memory Stack", async () => {
      const choice = cloud ? {provider:source.value} : {provider:"memorycloud",memorycloud:key.value.trim()};
      if (!cloud && !choice.memorycloud) { status.textContent = "Enter your Memory Stack API key."; return; }
      confirm.disabled = key.disabled = source.disabled = true;
      status.textContent = "Checking project storage…";
      try {
        await change(() => call<void>("change_memory_provider", {id:p.id,provider:current,choice}));
        key.value = "";
        modal.close();
      } catch (e) {
        status.textContent = (e as UiError).message || "Couldn’t update project memory.";
      } finally {
        confirm.disabled = key.disabled = source.disabled = false;
      }
    }, "primary");
    const source = h("select", { "aria-label":"Local memory storage" }, h("option", {value:"beads"}, "Beads"), h("option", {value:"markdown"}, "Markdown"));
    modal.append(closeX(() => modal.close()), h("h2", {}, `Memory for ${p.name}`),
      h("p", {}, cloud ? "Disconnect Memory Stack and reopen local memories. The hosted records stay in place." :
        "Memory Stack receives the key, text and priority in a dedicated project on memory-stack.com. Existing memories stay in place. Your API key stays in macOS Keychain."),
      cloud ? source : h("label", {}, "Memory Stack API key", key),
      h("p", {}, `Memory Stack project · yoke-${p.id}`),
      h("div", { class:"registry-actions" }, confirm, button("Open Memory Stack", () => {
        void call("open_url", {url:"https://memory-stack.com/app#today"}).catch(() => { status.textContent = "Open memory-stack.com and choose Settings → API Keys."; });
      })), status);
    modal.addEventListener("close", () => {key.value=""; modal.remove();});
    dismissible(modal, { close: () => modal.close() });
    document.body.append(modal);
    modal.showModal();
    if (!cloud) key.focus();
  };
  return h("div", {class:"board-tracker"}, `Saved memories in ${label}`,
    current === "postgres" || current === "memorystack" ? null :
    button(current === "memorycloud" ? "Manage Memory Stack" : "Connect Memory Stack", manage, "link"));
}
