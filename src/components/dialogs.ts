// The toolbar's dialogs: "Invite people" (the project's room) and "Add agent" (a bot in one of
// this Mac's Plow chats). Escape, a click outside or the close button closes them.
import { call, render, selectedProject } from "../app";
import { loadBots } from "../chat";
import { button, h } from "../dom";
import type { UiError } from "../logic";
import { roomFacts } from "../room";
import { deriveAlias, listCommand, listProblem, type ChatList, type PlowChat } from "../addAgent";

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
    // Escape in Add agent's rename field cancels the rename, not the dialog.
    if (e.target instanceof HTMLElement && e.target.matches("input.rename")) return;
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

type Bots = { aliases: Record<string, string>; plow_home: string | null };
type Listed = ChatList | { state: "error"; message: string } | null;

/** Bots reached through Plow chats: pick one of this Mac's Plow chats, rename or remove it. */
function botsForm(): HTMLElement {
  const box = h("div", { class: "bots" });
  const name = h("input", { name: "alias", placeholder: "grok", "aria-label": "Name", autocomplete: "off" });
  const chat = h("input", { name: "chat", placeholder: "cht_…", "aria-label": "Chat ID", autocomplete: "off", spellcheck: "false" });
  const manual = h("form", { class: "row" }, name, chat, h("button", { type: "submit", class: "btn primary" }, "Add"));
  let bots: Bots | null = null;
  let listed: Listed = null;
  let showManual = false;
  let renaming = "";
  let saving = false;
  let note = "";

  const chatName = (uid: string) => (listed?.state === "ready" ? listed.chats.find((c) => c.uid === uid)?.name : undefined);
  const addedRow = ([alias, uid]: [string, string]) => {
    const label = renaming === alias ? renameField(alias) : button(`@${alias}`, () => ((renaming = alias), draw()), "alias");
    if (renaming !== alias) label.title = "Rename";
    return h("li", {}, label, h("span", { class: "chat-name" }, chatName(uid) ?? ""), button("Remove", () => void save(() => call("remove_bot_alias", { alias }), `Removed @${alias}.`), "danger"));
  };
  const renameField = (alias: string) => {
    const input = h("input", { class: "rename", value: alias, "aria-label": `New name for @${alias}`, autocomplete: "off", spellcheck: "false" });
    let done = false;
    const commit = () => {
      if (done) return;
      done = true;
      renaming = "";
      const to = input.value.replace(/^@/, "").trim().toLowerCase();
      if (!to || to === alias) return draw();
      void save(() => call("rename_bot_alias", { from: alias, to }), `Renamed @${alias} to @${to}.`);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        done = true;
        renaming = "";
        draw();
        [...box.querySelectorAll<HTMLElement>("button.alias")].find((b) => b.textContent === `@${alias}`)?.focus();
      }
    });
    // A field taken away with the dialog saves nothing.
    input.addEventListener("blur", () => input.isConnected && commit());
    queueMicrotask(() => input.isConnected && (input.focus(), input.select()));
    return input;
  };
  const pick = (c: PlowChat, addedAs: string | undefined) => {
    const row = button(
      [h("span", { class: "chat-name" }, c.name), h("span", { class: "members" }, c.members.join(", ")), h("span", { class: "state" }, addedAs ? `Added as @${addedAs}` : "Add")],
      () => {
        if (addedAs || !bots || saving) return;
        const alias = deriveAlias(c.name, Object.keys(bots.aliases));
        void save(() => call("set_bot_alias", { alias, chat: c.uid }), `Added @${alias}. Click its name below to rename it.`);
      },
      addedAs ? "pick added" : "pick",
    );
    row.disabled = !!addedAs;
    return h("li", {}, row);
  };

  const draw = () => {
    const added = Object.entries(bots?.aliases ?? {});
    const byChat = new Map(added.map(([a, c]) => [c, a]));
    const problem = listed && listProblem(listed);
    box.replaceChildren(
      h("p", { class: "help" }, "Pick an agent to add. You can then talk to it in any chat by typing @name."),
      !listed
        ? h("p", { class: "muted" }, "Looking for your Plow chats…")
        : problem
          ? h("p", { class: "notice", role: "status" }, problem, " ", button("Try again", () => void list(), "link"))
          : h("ul", { class: "chat-picks", "aria-label": "Your Plow chats" }, ...(listed.state === "ready" ? listed.chats : []).map((c) => pick(c, byChat.get(c.uid)))),
      added.length ? h("h3", {}, "Added") : "",
      added.length ? h("ul", { class: "aliases" }, ...added.map(addedRow)) : "",
      showManual
        ? h(
            "div",
            { class: "manual" },
            h(
              "p",
              { class: "help" },
              "For a chat that isn't listed: in Terminal, run ",
              h("code", {}, listCommand(bots?.plow_home ?? null)),
              " and copy the chat's \"uid\" (it starts with cht_). Give it a name to type after @.",
            ),
            manual,
          )
        : button("Enter a chat ID manually", () => ((showManual = true), draw()), "link"),
      note ? h("p", { class: "notice", role: "status" }, note) : "",
    );
  };
  const load = async () => {
    try {
      bots = (await call<{ bots: Bots }>("get_settings")).bots;
    } catch (e) {
      note = `Can't load your agents: ${(e as UiError).message}`;
      bots = { aliases: {}, plow_home: null };
    }
    draw();
  };
  const list = async () => {
    listed = null;
    draw();
    try {
      listed = await call<ChatList>("list_plow_chats");
    } catch (e) {
      listed = { state: "error", message: (e as UiError).message };
    }
    draw();
  };
  const save = async (f: () => Promise<unknown>, done: string) => {
    saving = true;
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
      saving = false;
    }
  };
  manual.addEventListener("submit", (e) => {
    e.preventDefault();
    const alias = name.value.replace(/^@/, "").trim().toLowerCase();
    void save(() => call("set_bot_alias", { alias: name.value, chat: chat.value }), `Added @${alias}.`).then((ok) => ok && ((name.value = ""), (chat.value = "")));
  });
  draw();
  void load();
  void list();
  return box;
}
