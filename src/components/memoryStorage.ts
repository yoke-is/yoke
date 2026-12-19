import { browserGuest } from "../platform";
import { call } from "../app";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { isGuestIn } from "../role";
import { closeX } from "./closeX";

export function memoryStorage(p: Project, change: (apply: () => Promise<void>) => Promise<void>) {
  if (browserGuest || isGuestIn(p.id)) return null;
  const current = p.storage?.memories ?? "beads";
  const label = { beads: "Beads", markdown: "Markdown", postgres: "Postgres", memorystack: "Self-hosted MemoryStack", memorycloud: "Memory Stack" }[current];
  const manage = () => {
    const cloud = current === "memorycloud";
    const stack = current === "memorystack";
    const modal = h("dialog", { class:"project-registry", "aria-label":"Project memory" });
    const status = h("p", { role:"status" });
    const key = h("input", {type:"password", autocomplete:"off", spellcheck:"false", "aria-label":"Memory Stack API key"});
    const endpoint = h("input", {class:"stack-endpoint", autocomplete:"off", autocapitalize:"none", spellcheck:"false", placeholder:"HTTPS address ending in /api/v1", "aria-label":"Trusted MemoryStack API address"});
    const stackKey = h("input", {type:"password", autocomplete:"off", spellcheck:"false", "aria-label":"MemoryStack API key"});
    const source = h("select", { "aria-label":"Local memory storage" }, h("option", {value:"beads"}, "Beads"), h("option", {value:"markdown"}, "Markdown"));
    const provider = h("select", { "aria-label":"Memory provider" }, h("option", {value:"memorycloud"}, "Memory Stack (hosted)"), h("option", {value:"memorystack"}, "Self-hosted MemoryStack"));
    const controls: { disabled: boolean }[] = [key, endpoint, stackKey, source, provider];
    const hosted = () => {
      const memorycloud = key.value.trim();
      if (!memorycloud) { status.textContent = "Enter your Memory Stack API key."; return null; }
      return { provider: "memorycloud", memorycloud };
    };
    const selfHosted = () => {
      const c = { provider: "memorystack", endpoint: endpoint.value.trim(), memorystack: stackKey.value };
      if (!c.memorystack.trim() || !c.endpoint.startsWith("https://")) { status.textContent = "Enter your MemoryStack HTTPS address and API key."; return null; }
      return c;
    };
    const submit = (choice: () => Record<string, string> | null) => async () => {
      const c = choice();
      if (!c) return;
      for (const el of controls) el.disabled = true;
      status.textContent = "Checking project storage…";
      try {
        await change(() => call<void>("change_memory_provider", {id:p.id, provider:current, choice:c}));
        key.value = endpoint.value = stackKey.value = "";
        modal.close();
      } catch (e) {
        status.textContent = (e as UiError).message || "Couldn’t update project memory.";
      } finally {
        for (const el of controls) el.disabled = false;
      }
    };
    const confirm = button(
      cloud || stack ? "Use local memories" : "Connect Memory Stack",
      submit(cloud || stack ? () => ({ provider: source.value }) : () => (provider.value === "memorystack" ? selfHosted() : hosted())),
      "primary");
    controls.push(confirm);
    const open = button("Open Memory Stack", () => {
      void call("open_url", {url:"https://memory-stack.com/app#today"}).catch(() => { status.textContent = "Open memory-stack.com and choose Settings → API Keys."; });
    });
    const hostedRow = h("label", {}, "Memory Stack API key", key);
    const stackRows = h("div", {}, h("label", {}, "Trusted MemoryStack API address", endpoint), h("label", {}, "MemoryStack API key", stackKey));
    const title = h("h2", {}, `Memory for ${p.name}`);
    const actions = (...buttons: (HTMLElement | null)[]) => h("div", { class:"registry-actions" }, ...buttons.filter((b): b is HTMLElement => b !== null));
    if (cloud) {
      modal.append(closeX(() => modal.close()), title,
        h("p", {}, "Disconnect Memory Stack and reopen local memories. The hosted records stay in place."),
        source, h("p", {}, `Memory Stack project · yoke-${p.id}`), actions(confirm, open), status);
    } else if (stack) {
      const rekey = button("Save new address and key", submit(selfHosted));
      controls.push(rekey);
      modal.append(closeX(() => modal.close()), title,
        h("p", {}, "Disconnect MemoryStack and reopen local memories. The server’s records stay in place."),
        source,
        h("p", {}, "Or replace the saved address and key. Yoke verifies it can list this project’s memories first."),
        stackRows, h("p", {}, `MemoryStack user_id · ${p.id}`), actions(confirm, rekey), status);
    } else {
      const copy = h("p", {});
      const where = h("p", {});
      const refresh = () => {
        const self = provider.value === "memorystack";
        copy.textContent = self
          ? "Only saved memories go to this trusted server. Existing memories stay in place. Your address and API key stay in macOS Keychain."
          : "Memory Stack receives the key, text and priority in a dedicated project on memory-stack.com. Existing memories stay in place. Your API key stays in macOS Keychain.";
        hostedRow.hidden = self;
        stackRows.hidden = !self;
        where.textContent = self ? `MemoryStack user_id · ${p.id}` : `Memory Stack project · yoke-${p.id}`;
        open.hidden = self;
      };
      provider.onchange = refresh;
      refresh();
      modal.append(closeX(() => modal.close()), title, copy,
        h("label", {class:"memory-provider"}, "Memory provider", provider), hostedRow, stackRows, where, actions(confirm, open), status);
    }
    modal.addEventListener("close", () => {key.value = endpoint.value = stackKey.value = ""; modal.remove();});
    document.body.append(modal);
    modal.showModal();
    if (!cloud && !stack) key.focus();
  };
  return h("div", {class:"board-tracker"}, `Saved memories in ${label}`,
    current === "postgres" ? null :
    button(cloudOrStackLabel(current), manage, "link"));
}

function cloudOrStackLabel(current: string) {
  if (current === "memorycloud") return "Manage Memory Stack";
  if (current === "memorystack") return "Manage MemoryStack";
  return "Connect Memory Stack";
}
