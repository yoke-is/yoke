// The toolbar's dialogs: "Invite people" (the project's room) and "Add agent" (a new Claude or
// Codex cook in the project's kitchen, Grok through xAI's API, or a bot in one of this Mac's Plow
// chats), and an agent's instructions from its ⋯ menu. Escape, a click outside or the close button
// closes them.
import { open as openFolder } from "@tauri-apps/plugin-dialog";
import { call, refreshProject, render, selectedProject, showNotice, state } from "../app";
import { keepAgent } from "../agents";
import { chat as chatState, loadBots } from "../chat";
import { button, h } from "../dom";
import type { Project, UiError } from "../logic";
import { roomFacts } from "../room";
import { AGENT_TYPES, aliasFor, andList, deriveAlias, listCommand, listProblem, nextCookName, reachesPeople, type AgentType, type ChatList, type Hire, type HireBackend, type PlowChat } from "../addAgent";
import { CONSOLE_URL, GROK_NAME, GROK_TARGET, type GrokKey } from "../grok";
import { instructionsCopy, type AgentInstructions } from "../instructionsLogic";
import { closeX } from "./closeX";
import { codeChip, withCode } from "./codeSnippet";
import { startChatForm } from "./startChat";

type Instructions = { kind: "instructions"; project: string; cook: string; shown: string; reset: boolean };
type Open = { kind: "invite" | "bots"; project: string } | Instructions | null;
let open: Open = null;
/** The Add agent and instructions dialogs keep their element, and so what's typed, across renders. */
let botsEl: HTMLElement | null = null;
let instructionsEl: HTMLElement | null = null;

export function openDialog(kind: "invite" | "bots", project: string) {
  open = { kind, project };
  botsEl = null;
  render();
}

/** An agent's instructions: edit its own, or with `reset`, give it the default from Settings. */
export function openInstructions(project: string, cook: string, shown: string, reset: boolean) {
  open = { kind: "instructions", project, cook, shown, reset };
  instructionsEl = null;
  render();
}

export function closeDialog() {
  if (!open) return;
  open = botsEl = instructionsEl = null;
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
    h("div", { class: "whats-new dialog", role: "dialog", "aria-modal": "true", "aria-label": title }, closeX(closeDialog), h("h2", {}, title), ...body),
  );
  scrim.addEventListener("click", (e) => e.target === scrim && closeDialog());
  return scrim;
}

export function dialogOverlay(): HTMLElement | null {
  const p = selectedProject();
  if (!open || !p || p.id !== open.project) return (open = null);
  if (open.kind === "invite") {
    return modal("Invite people", roomFacts(p));
  }
  if (open.kind === "instructions") {
    const o = open;
    return (instructionsEl ??= modal(instructionsCopy(o.shown, o.reset, null).title, instructionsForm(p, o)));
  }
  return (botsEl ??= modal("Add agent", addAgentForm(p)));
}

const message = (e: unknown) => (e && typeof e === "object" && "message" in e ? String((e as UiError).message) : String(e));

/** The agent's instructions, loaded into a box to edit (or, for a reset, the default to save). */
function instructionsForm(p: Project, o: Instructions): HTMLElement {
  const lead = h("p", { class: "help" }, "Loading…");
  const box = h("textarea", { name: "instructions", rows: "12", "aria-label": `Instructions for ${o.shown}`, spellcheck: "false" });
  box.readOnly = true;
  const applies = h("p", { class: "help" });
  const save = h("button", { type: "submit", class: "btn primary" }, instructionsCopy(o.shown, o.reset, null).save);
  save.disabled = true;
  const out = h("p", { class: "hire-status", role: "status" });
  const form = h("form", { class: "instructions-form" }, lead, box, applies, h("div", { class: "row" }, save), out);
  void (async () => {
    try {
      const got = await call<AgentInstructions>("agent_instructions", { id: p.id, cook: o.cook });
      lead.textContent = instructionsCopy(o.shown, o.reset, got).lead;
      box.value = o.reset ? (await call<{ instructions: string }>("get_settings")).instructions : got.text;
      applies.textContent = got.locked ?? got.applies;
      // A reset saves the default as shown; only an edit is typed.
      box.readOnly = o.reset || !!got.locked;
      save.disabled = !!got.locked;
    } catch (e) {
      lead.textContent = `Couldn't load ${o.shown}'s instructions: ${message(e)}`;
    }
  })();
  form.addEventListener("submit", (ev) => {
    ev.preventDefault();
    save.disabled = true;
    out.textContent = "Saving…";
    const done = o.reset
      ? call("agent_instructions_reset", { id: p.id, cook: o.cook })
      : call("agent_instructions_set", { id: p.id, cook: o.cook, text: box.value });
    done.then(
      () => {
        closeDialog();
        showNotice(`${o.reset ? `Reset ${o.shown}'s instructions to the default.` : `Saved ${o.shown}'s instructions.`} ${applies.textContent}`);
      },
      (e) => {
        out.textContent = `Couldn't save: ${message(e)}`;
        save.disabled = false;
      },
    );
  });
  return form;
}

/** Add agent: a tile per kind of agent; Claude and Codex start a cook here, Plow agent starts a chat or opens the chat picker. */
function addAgentForm(p: Project): HTMLElement {
  const advanced = h("details", { class: "advanced" }, h("summary", {}, "Advanced"), h("h3", {}, "Connect an existing chat"));
  // Plow's chat list loads only for someone who opens it.
  const showChats = () => advanced.open && !advanced.querySelector(".bots") && advanced.append(botsForm());
  advanced.addEventListener("toggle", showChats);
  const hireBox = h("div", { class: "hire-box" });
  const tiles: HTMLButtonElement[] = [];
  const choose = (t: AgentType, tile: HTMLButtonElement) => {
    // Again on the chosen tile: keep what's typed in its form.
    if ((t.action.kind === "hire" || t.action.kind === "grok") && tile.getAttribute("aria-pressed") === "true") return;
    for (const x of tiles) x.setAttribute("aria-pressed", String(x === tile));
    if (t.action.kind === "hire") {
      hireBox.replaceChildren(hireForm(p, t.label, t.action.backend));
      hireBox.querySelector("input")?.focus();
    } else if (t.action.kind === "grok") {
      hireBox.replaceChildren(grokForm());
    } else if (t.action.kind === "plow") {
      // A chat started here is added to the list under Advanced: draw that list again.
      const fresh = () => advanced.querySelector(".bots")?.replaceWith(botsForm());
      hireBox.replaceChildren(startChatForm(fresh));
      advanced.open = true;
      showChats();
      hireBox.querySelector("input")?.focus();
    }
  };
  const tile = (t: AgentType) => {
    const b = button(
      [h("span", { class: "glyph", "aria-hidden": "true" }, t.glyph), h("span", { class: "label" }, t.label), h("span", { class: "blurb" }, t.blurb)],
      () => choose(t, b),
      `type-tile ${t.action.kind}`,
    );
    if (t.action.kind === "soon") b.disabled = true;
    else tiles.push(b);
    return h("li", {}, b);
  };
  return h(
    "div",
    { class: "add-agent" },
    h("p", { class: "help" }, `Choose the kind of agent to add to ${p.name}.`),
    h("ul", { class: "agent-types", "aria-label": "Kinds of agent" }, ...AGENT_TYPES.map(tile)),
    hireBox,
    advanced,
  );
}

/** Name and folder for a new cook, then `agent_hire`: what it came to shows below. */
function hireForm(p: Project, label: string, backend: HireBackend): HTMLElement {
  const st = state.status.get(p.id);
  const taken = new Set(st && typeof st === "object" && "agents" in st ? st.agents.map((a) => a.name) : []);
  const name = h("input", { name: "cook", value: nextCookName(backend, taken), "aria-label": "Name", autocomplete: "off", spellcheck: "false" });
  const folder = h("input", { name: "folder", value: p.folder, "aria-label": "Working folder", autocomplete: "off", spellcheck: "false" });
  // A folder picker only for this Mac: it can't browse another Mac's disk.
  const pick = p.kitchen.host === "local"
    ? button("Choose…", async () => {
        const dir = await openFolder({ directory: true, multiple: false, defaultPath: folder.value || undefined });
        if (typeof dir === "string") folder.value = dir;
      }, "btn")
    : null;
  const add = h("button", { type: "submit", class: "btn primary" }, "Add");
  const out = h("div", { class: "hire-status", role: "status" });
  const say = (...c: (Node | string)[]) => out.replaceChildren(h("p", { class: "notice" }, ...c));
  const form = h(
    "form",
    { class: "hire", "aria-label": `New ${label} agent` },
    h("label", {}, h("span", {}, "Name"), name),
    h("label", {}, h("span", {}, "Working folder"), h("span", { class: "row" }, folder, pick)),
    h("div", { class: "actions" }, add),
    out,
  );
  let busy = false;
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    const n = name.value.trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n)) return say("A name is letters, digits, - or _, with no spaces.");
    busy = add.disabled = true;
    out.replaceChildren(h("p", { class: "muted" }, `Adding ${n}…`));
    try {
      const r = await call<Hire>("agent_hire", { id: p.id, name: n, folder: folder.value.trim(), backend });
      if (r.state === "hired") {
        // Added on purpose: auto-retire leaves it be until the human says otherwise.
        keepAgent(p.id, n, true);
        void refreshProject(p.id);
        taken.add(n);
        name.value = nextCookName(backend, taken);
        say(`Added ${n}. It's starting up and shows under Agents when it's ready.`);
      } else {
        say(r.message, ...(r.command ? [" ", codeChip(r.command)] : []));
      }
    } catch (e) {
      say((e as UiError).message);
    } finally {
      busy = add.disabled = false;
    }
  });
  return form;
}

/**
 * Grok through xAI's API: with a key in the Keychain or 1Password, a name for it; without one,
 * where to make a key and where to keep it.
 */
function grokForm(): HTMLElement {
  const box = h("div", { class: "hire grok-setup", role: "group", "aria-label": "Grok" });
  const out = h("div", { class: "hire-status", role: "status" });
  const say = (...c: (Node | string)[]) => out.replaceChildren(h("p", { class: "notice" }, ...c));
  const errorOf = (e: unknown) => (e as UiError).message ?? String(e);

  const named = (source: string) => {
    const taken = Object.keys(chatState.bots.aliases);
    const name = h("input", { name: "grok-alias", value: deriveAlias("grok", taken), "aria-label": "Name", autocomplete: "off", spellcheck: "false" });
    const add = h("button", { type: "submit", class: "btn primary amber" }, "Add");
    const form = h(
      "form",
      { class: "hire", "aria-label": "New Grok agent" },
      h("p", { class: "help" }, `Grok answers in this chat when you type @ and its name. It sees the thread's recent messages. Yoke uses the xAI API key from ${source === "1password" ? "1Password" : "this Mac's Keychain"}.`),
      h("label", {}, h("span", {}, "Name"), name),
      h("div", { class: "actions" }, add),
      out,
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (add.disabled) return;
      const alias = name.value.trim().replace(/^@/, "").toLowerCase();
      if (!/^[a-z0-9_-]{1,32}$/.test(alias)) return say("A name is letters, digits, - or _, with no spaces.");
      add.disabled = true;
      try {
        await call("grok_add", { alias });
        await loadBots();
        name.value = deriveAlias("grok", Object.keys(chatState.bots.aliases));
        say(`Added @${alias}. Type @${alias} and your question in the chat.`);
      } catch (err) {
        say(errorOf(err));
      } finally {
        add.disabled = false;
      }
    });
    box.replaceChildren(form);
    queueMicrotask(() => name.isConnected && name.focus());
  };

  const needKey = (k: Extract<GrokKey, { state: "missing" }>) => {
    const key = h("input", { type: "password", name: "xai-key", placeholder: "xai-…", "aria-label": "xAI API key", autocomplete: "off", spellcheck: "false" });
    const save = h("button", { type: "submit", class: "btn primary amber" }, "Save key");
    const link = k.console || CONSOLE_URL;
    const form = h(
      "form",
      { class: "hire", "aria-label": "Save an xAI API key" },
      h("p", { class: "help" }, "Grok needs an xAI API key. Create one in the xAI console (sign in, then API Keys), and paste it here. Yoke keeps it in this Mac's Keychain and never shows it again."),
      h("div", { class: "key-link" }, codeChip(link), button("Open", () => void call("open_url", { url: link }).catch((e) => say(errorOf(e))), "btn")),
      h("label", {}, h("span", {}, "xAI API key"), h("span", { class: "row" }, key, save)),
      h("div", { class: "key-link" }, h("p", { class: "help" }, "Or keep it in 1Password: an item named ", h("b", {}, k.vault_item), " in a vault named Yoke, then click Check again."), button("Check again", () => void check(), "btn")),
      out,
    );
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (save.disabled || !key.value.trim()) return;
      save.disabled = true;
      try {
        const r = await call<GrokKey>("grok_save_key", { key: key.value });
        key.value = "";
        if (r.state === "ready") named(r.source);
      } catch (err) {
        say(errorOf(err));
      } finally {
        save.disabled = false;
      }
    });
    box.replaceChildren(form);
    queueMicrotask(() => key.isConnected && key.focus());
  };

  const check = async () => {
    box.replaceChildren(h("p", { class: "muted" }, "Looking for your xAI API key…"));
    try {
      const k = await call<GrokKey>("grok_status");
      if (k.state === "ready") named(k.source);
      else needKey(k);
    } catch (err) {
      box.replaceChildren(h("p", { class: "notice" }, `Yoke couldn't check for an xAI API key (${errorOf(err)}). `, button("Try again", () => void check(), "btn")));
    }
  };
  void check();
  return box;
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
  /** The "Other chats" section is open, and the chat with people awaiting a yes. */
  let othersOpen = false;
  let confirming = "";

  const chatOf = (uid: string) => (listed?.state === "ready" ? listed.chats.find((c) => c.uid === uid) : undefined);
  const addedRow = ([alias, uid]: [string, string]) => {
    const label = renaming === alias ? renameField(alias) : button(`@${alias}`, () => ((renaming = alias), draw()), "alias");
    if (renaming !== alias) label.title = "Rename";
    const c = chatOf(uid);
    const reach = c?.kind === "people" ? h("span", { class: "reaches" }, `Reaches ${andList(c.people)}`) : "";
    return h("li", {}, label, h("span", { class: "chat-name" }, uid === GROK_TARGET ? `${GROK_NAME} (xAI API)` : (c?.name ?? ""), reach), button("Remove", () => void save(() => call("remove_bot_alias", { alias }), `Removed @${alias}.`), "danger"));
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
  const add = (c: PlowChat) => {
    if (!bots || saving) return;
    confirming = "";
    const alias = aliasFor(c, Object.keys(bots.aliases));
    void save(() => call("set_bot_alias", { alias, chat: c.uid }), `Added @${alias}. Click its name below to rename it.`);
  };
  const pick = (c: PlowChat, addedAs: string | undefined) => {
    const row = button(
      [h("span", { class: "chat-name" }, c.name), h("span", { class: "members" }, c.members.join(", ")), h("span", { class: "state" }, addedAs ? `Added as @${addedAs}` : "Add")],
      () => {
        if (addedAs) return;
        // A chat with people in it is added only once the user says yes to reaching them.
        if (c.kind === "people") {
          confirming = c.uid;
          draw();
          // The question takes focus once, on its safe answer.
          return box.querySelector<HTMLElement>(".confirm .cancel")?.focus();
        }
        add(c);
      },
      addedAs ? "pick added" : "pick",
    );
    row.disabled = !!addedAs;
    const ask =
      confirming === c.uid && !addedAs
        ? h(
            "div",
            { class: "confirm", role: "alert" },
            h("p", {}, reachesPeople(c)),
            h("div", { class: "row" }, button("Cancel", () => ((confirming = ""), draw()), "btn cancel"), button("Add anyway", () => add(c), "btn primary")),
          )
        : "";
    return h("li", {}, row, ask);
  };
  const others = (chats: PlowChat[], byChat: Map<string, string>) => {
    if (!chats.length) return "";
    const d = h(
      "details",
      { class: "other-chats" },
      h("summary", {}, `Other chats (${chats.length})`),
      h("p", { class: "help" }, "Chats with people in them, and your chat with just you. Messages you @ to a chat reach whoever is in it."),
      h("ul", { class: "chat-picks", "aria-label": "Other chats" }, ...chats.map((c) => pick(c, byChat.get(c.uid)))),
    ) as HTMLDetailsElement;
    d.open = othersOpen;
    d.addEventListener("toggle", () => (othersOpen = d.open));
    return d;
  };

  const draw = () => {
    const added = Object.entries(bots?.aliases ?? {});
    const byChat = new Map(added.map(([a, c]) => [c, a]));
    const problem = listed && listProblem(listed);
    const ready = listed?.state === "ready" ? listed.chats : [];
    box.replaceChildren(
      h("p", { class: "help" }, "Pick a Plow chat that has an agent in it. You can then talk to it in any chat by typing @name."),
      !listed
        ? h("p", { class: "muted" }, "Looking for your Plow chats…")
        : problem
          ? h("p", { class: "notice", role: "status" }, ...withCode(problem), " ", button("Try again", () => void list(), "link"))
          : h("ul", { class: "chat-picks", "aria-label": "Agents in your Plow chats" }, ...ready.filter((c) => c.kind === "agent").map((c) => pick(c, byChat.get(c.uid)))),
      listed ? others(ready.filter((c) => c.kind !== "agent"), byChat) : "",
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
              codeChip(listCommand(bots?.plow_home ?? null)),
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
    confirming = "";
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
