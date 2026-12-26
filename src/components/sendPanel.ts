// The image viewer's Send to agent button and what it opens: which agent, a few words, Send.
import "./sendPanel.css";
import { Bot } from "lucide";
import { button, h } from "../dom";
import { iconButton } from "./icons";
import { toast } from "./toast";

export interface SendChoice {
  /** The agent's name in its swarm; absent for the Concierge. */
  cook?: string;
  label: string;
  /** What runs it, such as "Codex", when known. */
  kind?: string;
  /** What keeps it from starting on this now, if anything. */
  now?: "working" | "not taking work";
}

export interface SendTo {
  choices: () => SendChoice[];
  /** What goes when the person writes nothing. */
  placeholder: string;
  /** Resolves to a line saying where it went; rejects with a `message` saying why it didn't. */
  send: (to: SendChoice, words: string, picture: string) => Promise<string>;
}

const keyOf = (c: SendChoice) => c.cook ?? "";
/** The agent last sent to, offered first next time. */
let last: string | null = null;

export function sendPanel(image: HTMLImageElement, note: HTMLElement, to: SendTo) {
  const who = h("select", { class: "viewer-send-agent" });
  const words = h("textarea", { rows: "2", placeholder: to.placeholder });
  const go = button("Send", () => void send(), "btn");
  const panel = h("div", { class: "viewer-send-options", id: "viewer-send-options", role: "group", "aria-label": "Send to agent", hidden: "" },
    h("label", {}, "Agent", who),
    h("label", {}, "Message (optional)", words),
    h("p", { class: "help" }, "Sends the picture and the details of what’s in it."),
    go);
  let choices: SendChoice[] = [];
  let busy = false;

  const trigger = iconButton(Bot, "Send to agent", () => {
    if (!panel.hidden) return dismiss();
    fill();
    panel.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    who.focus();
  }, "viewer-action viewer-send");
  trigger.setAttribute("aria-controls", panel.id);
  trigger.setAttribute("aria-expanded", "false");

  /** The agents as they are now, keeping the one already picked. */
  function fill() {
    const was = choices.length ? who.value : last;
    choices = to.choices();
    who.replaceChildren(...choices.map((c) =>
      h("option", { value: keyOf(c) }, [c.label, c.kind, c.now].filter(Boolean).join(" · "))));
    const kept = choices.find((c) => keyOf(c) === was) ?? choices[0];
    if (kept) who.value = keyOf(kept);
    go.disabled = !kept;
  }

  function dismiss(focus = true) {
    panel.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (focus) trigger.focus();
  }

  /** In the viewer, or over the window when the person has closed it meanwhile. */
  const say = (text: string) => {
    if (note.isConnected) note.textContent = text;
    else toast(text);
  };

  async function send() {
    const choice = choices.find((c) => keyOf(c) === who.value);
    if (busy || !choice) return;
    busy = go.disabled = true;
    say(`Sending to ${choice.label}…`);
    try {
      const sent = await to.send(choice, words.value, image.src);
      last = keyOf(choice);
      words.value = "";
      if (!panel.hidden) dismiss(panel.contains(document.activeElement) || document.activeElement === document.body);
      say(sent);
    } catch (e) {
      say(`Couldn't send it to ${choice.label}: ${(e as { message?: string } | null)?.message ?? "try again."}`);
    } finally {
      busy = go.disabled = false;
    }
  }

  // As in the chat: Enter sends, Shift+Enter starts a line.
  words.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    void send();
  });
  return { trigger, panel, controls: (): HTMLElement[] => [who, words, go], dismiss };
}
