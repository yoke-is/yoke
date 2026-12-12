// The toolbar's dialogs: "Invite people" (the project's room) and "Add agent" (a bot in a Plow
// chat). Escape, a click outside or the close button closes them.
import { call, render, selectedProject } from "../app";
import { loadBots } from "../chat";
import { button, h } from "../dom";
import type { UiError } from "../logic";
import { roomFacts } from "../room";

type Open = { kind: "invite" | "bots"; project: string } | null;
let open: Open = null;
/** The Add agent dialog keeps its element, and so its half-typed fields, across renders. */
let botsEl: HTMLElement | null = null;

export function openDialog(kind: "invite" | "bots", project: string) {
  open = { kind, project };
  botsEl = null;
  render();
}

export function closeDialog() {
  if (!open) return;
  open = botsEl = null;
  render();
}

// Capture: it runs before the live view's own Escape, which then sees the key handled.
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key !== "Escape" || !open) return;
    e.preventDefault();
    closeDialog();
  },
  true,
);

function modal(title: string, ...body: (Node | null)[]): HTMLElement {
  const scrim = h(
    "div",
    { class: "whats-new-scrim" },
    h("div", { class: "whats-new dialog", role: "dialog", "aria-modal": "true", "aria-label": title }, h("h2", {}, title), ...body, h("div", { class: "actions" }, button("Done", closeDialog, "btn"))),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && closeDialog());
  return scrim;
}

export function dialogOverlay(): HTMLElement | null {
  const p = selectedProject();
  if (!open || !p || p.id !== open.project) return (open = null);
  if (open.kind === "invite") {
    return modal("Invite people", h("p", { class: "help" }, `Guests join ${p.name}'s chat with a single-use link; you admit each one.`), roomFacts(p));
  }
  return (botsEl ??= modal("Add agent", botsForm()));
}

type Bots = { aliases: Record<string, string> };

/** Bots reached through Plow chats: the list, Remove, and a form to add one. */
function botsForm(): HTMLElement {
  const box = h("div", { class: "bots" });
  const alias = h("input", { name: "alias", placeholder: "grok", "aria-label": "Alias", autocomplete: "off" });
  const chat = h("input", { name: "chat", placeholder: "cht_…", "aria-label": "Plow chat uid", autocomplete: "off", spellcheck: "false" });
  const form = h("form", { class: "row" }, alias, chat, h("button", { type: "submit", class: "btn primary" }, "Add"));
  let note = "";
  const draw = (bots: Bots | null) => {
    const list = Object.entries(bots?.aliases ?? {});
    box.replaceChildren(
      h("p", { class: "help" }, "Type @alias in a chat to send to that bot's Plow chat; its replies show in the thread. Use the uid from plow chat list."),
      !bots
        ? h("p", { class: "muted" }, "Loading…")
        : list.length
          ? h("ul", { class: "aliases" }, ...list.map(([a, c]) => h("li", {}, h("b", {}, `@${a}`), h("code", {}, c), button("Remove", () => void save(() => call("remove_bot_alias", { alias: a }), `Removed @${a}.`), "danger"))))
          : h("p", { class: "muted" }, "No bots yet. Add Grok: an alias (grok) and the uid of its Plow chat."),
      form,
      note ? h("p", { class: "notice", role: "status" }, note) : "",
    );
  };
  const load = async () => {
    try {
      draw((await call<{ bots: Bots }>("get_settings")).bots);
    } catch (e) {
      note = `Can't load bots: ${(e as UiError).message}`;
      draw({ aliases: {} });
    }
  };
  const save = async (f: () => Promise<unknown>, done: string) => {
    try {
      await f();
      note = done;
      void loadBots();
      return true;
    } catch (e) {
      note = (e as UiError).message;
      return false;
    } finally {
      await load();
    }
  };
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const name = alias.value.replace(/^@/, "").trim().toLowerCase();
    void save(() => call("set_bot_alias", { alias: alias.value, chat: chat.value }), `Added @${name}.`).then((ok) => ok && ((alias.value = ""), (chat.value = "")));
  });
  draw(null);
  void load();
  return box;
}
