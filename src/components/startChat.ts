// Add agent's Plow agent tile: start a chat with an agent by its number or email.
// This Mac's Plow agent texts it (`start_plow_chat`), and the new chat is saved
// as an @alias when Plow says the other end is an agent.
import { call } from "../app";
import { aliasFor } from "../addAgent";
import { loadBots } from "../chat";
import { h } from "../dom";
import type { UiError } from "../logic";
import { START_TEXT, startedNote, unsavedNote, type Added, type Started } from "../startChatLogic";

/** The alias the started chat already has, else a new one saved for it. */
async function addAlias(s: Started): Promise<Added> {
  const { aliases } = (await call<{ bots: { aliases: Record<string, string> } }>("get_settings")).bots;
  const existing = Object.entries(aliases).find(([, uid]) => uid === s.chat.uid)?.[0];
  if (existing) return { alias: existing, existing: true };
  const alias = aliasFor(s.chat, Object.keys(aliases));
  await call("set_bot_alias", { alias, chat: s.chat.uid });
  return { alias, existing: false };
}

/** The form; `onAdded` runs after a new alias is saved. */
export function startChatForm(onAdded: () => void): HTMLElement {
  const handle = h("input", {
    name: "handle",
    placeholder: "+1 415 555 0100 or agent@example.com",
    "aria-label": "Agent's number or email",
    autocomplete: "off",
    spellcheck: "false",
  });
  const go = h("button", { type: "submit", class: "btn primary" }, "Text this agent");
  const status = h("p", { class: "notice", role: "status", hidden: "" });
  const say = (text: string) => {
    status.textContent = text;
    status.hidden = !text;
  };
  const form = h(
    "form",
    { class: "start-chat" },
    h("h3", {}, "Start a chat with an agent"),
    h("p", { class: "help" }, `Enter the agent's number, with its country code, or its iMessage email. Your Plow agent texts it: “${START_TEXT}”`),
    h("div", { class: "row" }, handle, go),
    status,
  );
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const who = handle.value.trim();
    if (!who || go.disabled) return;
    go.disabled = true;
    say("Texting…");
    void (async () => {
      try {
        const s = await call<Started>("start_plow_chat", { handle: who, text: START_TEXT });
        let added: Added | null = null;
        if (s.chat.kind === "agent") {
          try {
            added = await addAlias(s);
          } catch (err) {
            return say(unsavedNote(who, (err as UiError).message));
          }
          if (!added.existing) {
            void loadBots();
            onAdded();
          }
          handle.value = "";
        }
        say(startedNote(who, s, added));
      } catch (err) {
        say((err as UiError).message);
      } finally {
        go.disabled = false;
      }
    })();
  });
  return form;
}
