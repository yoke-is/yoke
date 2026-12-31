// New chat, opened from Discuss's bar: pick a channel, a group, or one or several people,
// and write the message. Several people each get it as a direct message of their own.
import { used } from "../called";
import { chat, sendMessage } from "../chat";
import { dmLists, openDm, refreshDms, sendDmTo } from "../dm";
import { button, focusAgain, focusKeyed, h } from "../dom";
import type { Project } from "../logic";
import { newMessageId } from "../messageIdLogic";
import { sendKeyHint, sendsNow } from "../sendKey";
import { viewing } from "./attachments";
import { icon } from "./icons";
import { channelsOf, hasChannels, showChannel } from "./channelsPanel";
import { closeX } from "./closeX";
import { modal } from "./modal";
import { dmPeople } from "../sketchDm";
import { SquarePen } from "lucide";

type Kind = "channel" | "group" | "person";
export interface Recipient {
  kind: Kind;
  id: string;
  name: string;
}
const HEADS: Record<Kind, string> = { channel: "Channels", group: "Groups", person: "People" };

/** Where a message can go from here. People only where this Yoke has direct messages. */
export function recipients(p: Project): Recipient[] {
  const channels = channelsOf(p.id).channels.map((c) => ({ kind: c.people ? "group" as const : "channel" as const, id: c.id, name: c.name }));
  const people = dmLists.has(p.id) ? dmPeople(p).map(({ id, name }) => ({ kind: "person" as const, id, name })) : [];
  return [...channels, ...people.sort((a, b) => a.name.localeCompare(b.name))];
}

/** One channel or group, or any number of people: picking one kind lets go of the other. */
export function picked(now: readonly Recipient[], r: Recipient, on: boolean): Recipient[] {
  const rest = now.filter((x) => x !== r);
  if (!on) return rest;
  return r.kind === "person" ? [...rest.filter((x) => x.kind === "person"), r] : [r];
}

/** What was written in each project's New chat and not sent, so closing it loses nothing. */
const drafts = new Map<string, string>();

/** Opens New chat. Null for a Viewer, who can't write in a channel or start a direct message, and
 *  for someone invited whose channels haven't come. */
export function newChatButton(p: Project): HTMLElement | null {
  if (viewing(p.id) || !hasChannels(p.id)) return null;
  const b = focusKeyed(button([icon(SquarePen, 14), h("span", {}, "New chat")], () => void openNewChat(p), "new-chat"), `new-chat:${p.id}`);
  b.title = "New chat";
  b.setAttribute("aria-label", "New chat");
  return b;
}

export async function openNewChat(p: Project): Promise<void> {
  const from = document.activeElement as HTMLElement | null;
  // Not read yet just after Yoke opens; the people wait for it.
  if (!dmLists.has(p.id)) await refreshDms();
  if (document.querySelector(".new-chat-dialog")) return;
  const all = recipients(p);
  let to: Recipient[] = [];
  let sending = false;
  /** The send a retry repeats: the same words to the same place go under the same id, once. */
  let press = { of: "", id: "" };

  // Not while sending: a failure would have nowhere to show, and reopened, the words could go twice.
  const close = () => {
    if (sending) return;
    release(false);
    if (el.open) el.close();
    el.remove();
    if (from) focusAgain(from);
  };
  const find = h("input", { type: "text", class: "new-chat-find", placeholder: "Find a channel, group or person", "aria-label": "Find a channel, group or person" });
  const rows = all.map((r) => {
    const box = h("input", { type: "checkbox" });
    box.addEventListener("change", () => {
      to = picked(to, r, box.checked);
      sync();
    });
    return { r, box, row: h("label", { class: "new-chat-pick" }, box, r.kind === "channel" ? `#${r.name}` : r.name) };
  });
  const sections = (Object.keys(HEADS) as Kind[]).flatMap((kind) => {
    const of = rows.filter((x) => x.r.kind === kind);
    return of.length ? [{ of, el: h("fieldset", {}, h("legend", {}, HEADS[kind]), ...of.map((x) => x.row)) }] : [];
  });
  const none = h("p", { class: "muted", role: "status" });
  find.addEventListener("input", () => {
    const q = find.value.trim().replace(/^[#@]/, "").toLowerCase();
    for (const s of sections) {
      for (const x of s.of) x.row.hidden = !x.r.name.toLowerCase().includes(q);
      s.el.hidden = s.of.every((x) => x.row.hidden);
    }
    none.textContent = sections.every((s) => s.el.hidden) ? "No matches" : "";
  });
  const goes = h("p", { class: "new-chat-goes", role: "status" });
  const text = h("textarea", { rows: "4", placeholder: "Write a message", "aria-label": "Message" });
  text.value = drafts.get(p.id) ?? "";
  text.addEventListener("input", () => {
    drafts.set(p.id, text.value);
    sync();
  });
  const problem = h("p", { class: "channel-error", role: "alert" });
  const sendButton = h("button", { type: "submit", class: "btn primary" }, "Send");

  function sync() {
    for (const x of rows) {
      x.box.checked = to.includes(x.r);
      x.box.disabled = sending;
    }
    const names = to.map((r) => (r.kind === "channel" ? `#${r.name}` : r.name)).join(", ");
    goes.textContent = !to.length ? "Choose who this goes to." : `To ${names}.${to.length > 1 ? " Each person gets their own direct message. To talk together, make a group." : ""}`;
    text.readOnly = sending;
    sendButton.disabled = sending || !to.length || !text.value.trim();
    sendButton.textContent = sending ? "Sending…" : "Send";
  }

  async function sendAll(words: string): Promise<string | null> {
    const [first] = to;
    if (first.kind !== "person") {
      const of = JSON.stringify([first.id, words]);
      if (press.of !== of) press = { of, id: newMessageId() };
      if (await sendMessage(p, words, undefined, false, words, [], first.id, press.id, false, true)) {
        used("message_sent");
        showChannel(p.id, first.id);
        return null;
      }
      // Said here, not under the message box, which didn't send it.
      const why = chat.sendError.get(p.id) ?? "Yoke couldn't send that.";
      chat.sendError.delete(p.id);
      return why;
    }
    const alone = to.length === 1;
    const sent: string[] = [];
    const failed: string[] = [];
    for (const r of [...to]) {
      const why = await sendDmTo(p.id, r.id, words);
      if (why) failed.push(`${r.name}: ${why}`);
      else {
        // Let go of, so a second press sends only to those it didn't reach.
        sent.push(r.name);
        to = to.filter((x) => x !== r);
      }
    }
    if (failed.length) return `${sent.length ? `Sent to ${sent.join(", ")}. ` : ""}Not sent to ${failed.join(" ")}`;
    if (alone) openDm(p.id, first.id);
    return null;
  }

  const form = h("form", {}, find, h("div", { class: "new-chat-list" }, ...sections.map((s) => s.el), none), goes, text, sendKeyHint(), problem, h("div", { class: "new-chat-actions" }, sendButton));
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (sendButton.disabled) return;
    sending = true;
    problem.textContent = "";
    sync();
    void sendAll(text.value.trim()).catch(() => "Yoke couldn't send that.").then((why) => {
      sending = false;
      if (!why) {
        drafts.delete(p.id);
        return close();
      }
      problem.textContent = why;
      sync();
    });
  });
  text.addEventListener("keydown", (e) => {
    if (!sendsNow(e)) return;
    e.preventDefault();
    if (!e.repeat) form.requestSubmit();
  });
  // Return in the search or on a choice would press Send.
  form.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target instanceof HTMLInputElement) e.preventDefault(); });

  const el = h("dialog", { class: "blocked-dialog new-chat-dialog", "aria-labelledby": "new-chat-title" },
    h("section", { class: "blocked-dialog-card" }, closeX(close), h("h2", { id: "new-chat-title" }, "New chat"), form));
  const release = modal(el, { escape: close });
  el.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  el.addEventListener("pointerdown", (e) => { if (e.target === el) close(); });
  document.body.append(el);
  el.showModal();
  sync();
  find.focus();
}
