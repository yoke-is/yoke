// New chat, a page in place of the channel: type who it goes to, a channel, a group, or one or more
// people, and write the message. One person's past conversation shows under them. Several people
// share one conversation, a group, where the person here can make one.
import { SquarePen, Users } from "lucide";
import { used } from "../called";
import { call, render, state } from "../app";
import { channelOldLine, cleanChannelName, type Channel } from "../channelsLogic";
import { chat, sendMessage } from "../chat";
import { dmLists, markReadWith, openDm, readDm, refreshDms, sendDmTo } from "../dm";
import { readUpTo, sameThread, type DmThread } from "../dmLogic";
import { button, focusKeyed, h } from "../dom";
import { plainSentence, type Project } from "../logic";
import { initials } from "../memberAvatarsLogic";
import { newMessageId } from "../messageIdLogic";
import { memberAvatar, photoAt } from "../photos";
import { isGuestIn } from "../role";
import { composing, sendKeyHint, sendsNow } from "../sendKey";
import { andList, dmPeople } from "../sketchDm";
import { closeThreadList, newChatShown, showNewChat } from "../threadOpen";
import { pointTo } from "./activeOption";
import { viewing } from "./attachments";
import { channelPeople, channelsOf, groupWith, hasChannels, makeGroup, showChannel } from "./channelsPanel";
import { dmLine } from "./dmPanel";
import { icon } from "./icons";
import { toast } from "./toast";

export interface Recipient {
  kind: "channel" | "group" | "person";
  id: string;
  name: string;
  photo?: string | null;
}

/** Where a message can go from here. People only where this Yoke has direct messages. */
export function recipients(p: Project): Recipient[] {
  const channels = channelsOf(p.id).channels.map((c) => ({ kind: c.people ? "group" as const : "channel" as const, id: c.id, name: c.name }));
  const people = dmLists.has(p.id) ? dmPeople(p).map(({ id, name, photo }) => ({ kind: "person" as const, id, name, photo })) : [];
  return [...channels, ...people.sort((a, b) => a.name.localeCompare(b.name))];
}

/** Those of `all` that `typed` finds and can join `to`: a name that starts with it first, then one
 *  with a word that does. A channel or group goes alone. */
export function matching(all: readonly Recipient[], to: readonly Recipient[], typed: string): Recipient[] {
  const q = typed.trim().replace(/^[#@]/, "").toLowerCase();
  const rank = (r: Recipient) => {
    const name = r.name.toLowerCase();
    return name.startsWith(q) ? 0 : name.includes(` ${q}`) ? 1 : name.includes(q) ? 2 : 3;
  };
  return all.filter((r) => rank(r) < 3 && (!to.length || (to[0].kind === "person" && r.kind === "person" && !to.some((x) => x.id === r.id))))
    .sort((a, b) => rank(a) - rank(b));
}

const MAX_NAME = 40;
/** What a group of `names` is called when nobody named it, unlike any of `taken`. */
export function nameFor(names: readonly string[], taken: readonly string[]): string {
  const first = names.map((n) => n.split(" ")[0]);
  const said = [andList(names), andList(first), `${first[0]} and ${names.length - 1} others`].find((n) => n.length <= MAX_NAME) ?? `${names.length} people`;
  const used = new Set(taken.map((n) => n.toLowerCase()));
  let name = said;
  for (let i = 2; used.has(name.toLowerCase()); i++) name = `${said.slice(0, MAX_NAME - 4)} ${i}`;
  return name;
}

interface Page {
  el: HTMLElement;
  find: HTMLInputElement;
  sync(p: Project): void;
}
/** Each project's page, kept while another view shows, so leaving it loses nothing. */
const pages = new Map<string, Page>();

/** Opens New chat. Null for a Viewer, who can't write in a channel or start a direct message, and
 *  for someone invited whose channels haven't come. */
export function newChatButton(p: Project): HTMLElement | null {
  if (viewing(p.id) || !hasChannels(p.id)) return null;
  const b = focusKeyed(button([icon(SquarePen, 14), h("span", {}, "New chat")], () => void openNewChat(p), "new-chat"), `new-chat:${p.id}`);
  b.title = "New chat";
  b.setAttribute("aria-label", "New chat");
  if (newChatShown(p.id)) b.setAttribute("aria-current", "true");
  return b;
}

/** Show New chat in place of `p`'s channel, ready to type who it goes to. */
export async function openNewChat(p: Project): Promise<void> {
  showNewChat(p.id);
  render();
  pages.get(p.id)?.find.focus();
  // Not read yet just after Yoke opens; the people show once they are.
  if (dmLists.has(p.id)) return;
  await refreshDms();
  render();
}

export function newChatPage(p: Project): HTMLElement {
  let page = pages.get(p.id);
  if (!page) pages.set(p.id, (page = make(p)));
  page.sync(p);
  return page.el;
}

const RETRY_MS = 5000;

/** Who can read a group of `people`: `all`, unless one of them needs a newer Yoke to. */
function readers(p: Project, people: Channel["people"], all: string): string {
  const old = channelOldLine({ people }, channelPeople(p));
  return old ? `The project's agents can read it. ${old}` : all;
}

const label = (r: Recipient) => (r.kind === "channel" ? `#${r.name}` : r.name);
const face = (r: Recipient) => (r.kind === "person" ? memberAvatar(initials(r.name), r.name, photoAt(r.photo), null) : r.kind === "group" ? icon(Users, 14) : null);

function make(p: Project): Page {
  let to: Recipient[] = [];
  let sending = false;
  /** The failed send a retry repeats: the same words to the same place go under the same id, once. */
  let press = { of: "", id: "" };
  let options: Recipient[] = [];
  let active = 0;
  let listing = false;
  /** The past conversation drawn, and the state of it that was read. */
  let past: { with: string; of: string; got: DmThread | null; error?: string } | null = null;
  /** How far the past conversation was marked read, by person. */
  const read = new Map<string, number>();
  /** A mark is on its way, or one wasn't saved and waits to be tried again. */
  let marking = false;

  const tags = h("span", { class: "new-chat-tags" });
  const find = h("input", {
    type: "text", class: "new-chat-find", role: "combobox", "aria-label": "To", "aria-autocomplete": "list", "aria-expanded": "false",
    "aria-controls": "new-chat-options", autocomplete: "off", spellcheck: "false",
  });
  const list = h("div", { id: "new-chat-options", class: "new-chat-options", role: "listbox", "aria-label": "People and channels", hidden: "" });
  const none = h("p", { class: "muted new-chat-none", role: "status" });
  const name = h("input", { type: "text", class: "new-chat-name", maxlength: String(MAX_NAME), placeholder: "Name the conversation (optional)", "aria-label": "Name the conversation (optional)" });
  const goes = h("p", { class: "new-chat-goes muted", role: "status" });
  const before = h("ol", { class: "dm-lines new-chat-past" });
  const text = h("textarea", { rows: "3", placeholder: "Write a message", "aria-label": "Message" });
  const problem = h("p", { class: "channel-error", role: "alert" });
  const sendButton = h("button", { type: "submit", class: "btn primary" }, "Send");

  const shared = () => to.length > 1 && !isGuestIn(p.id);
  const ids = () => to.map((r) => r.id);
  const groupNamed = () => groupWith(p.id, ids(), cleanChannelName(name.value));

  function pick(r: Recipient | undefined) {
    if (!r || sending) return;
    to = [...to, r];
    find.value = "";
    problem.textContent = "";
    listing = false;
    draw();
    find.focus();
  }
  function drop(r: Recipient) {
    if (sending) return;
    to = to.filter((x) => x !== r);
    problem.textContent = "";
    draw();
    find.focus();
  }

  function drawOptions() {
    options = listing ? matching(recipients(p), to, find.value) : [];
    active = Math.min(active, Math.max(options.length - 1, 0));
    list.replaceChildren(...options.map((r, i) => {
      const row = h("div", { id: `new-chat-option-${i}`, class: "new-chat-option", role: "option", "aria-selected": String(i === active) }, face(r), label(r));
      row.addEventListener("click", () => pick(r));
      return row;
    }));
    list.hidden = !options.length;
    find.setAttribute("aria-expanded", String(!list.hidden));
    const chosen = list.children[active] as HTMLElement | undefined;
    pointTo(find, chosen);
    chosen?.scrollIntoView?.({ block: "nearest" });
    none.textContent = !listing || options.length || !find.value.trim() ? ""
      : to.length && to[0].kind !== "person" ? `A message to ${label(to[0])} goes only there. Remove it to write to someone else.` : "No matches";
  }

  /** What was said with the one person chosen, read again when it changed. */
  function drawPast() {
    const one = to.length === 1 && to[0].kind === "person" ? to[0] : null;
    if (!one) {
      past = null;
      before.replaceChildren();
      return;
    }
    const of = JSON.stringify(dmLists.get(p.id)?.conversations.find((c) => c.with === one.id) ?? null);
    if (past?.with === one.id && past.of === of) return;
    const reading = (past = { with: one.id, of, got: past?.with === one.id ? past.got : null } as NonNullable<typeof past>);
    const show = () => {
      const { got, error } = reading;
      before.replaceChildren(...(error && !got ? [h("li", { class: "note" }, error)]
        : !got ? [h("li", { class: "note" }, "Loading…")]
        : got.messages.length ? got.messages.map((m) => dmLine(m, got.me, one.name))
        : [h("li", { class: "note" }, `This is the start of your conversation with ${one.name}. Only you two see it, and no agent does.`)]));
    };
    const had = reading.got;
    if (!had) show();
    void readDm(p.id, one.id).then((got) => { reading.got = got; }, (e) => {
      reading.error = plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't read this conversation." });
    }).then(() => {
      if (past !== reading) return;
      if (had && reading.error) {
        // What was read stays, and a later draw reads again.
        setTimeout(() => {
          reading.of = "";
          if (past === reading && newChatShown(p.id)) render();
        }, RETRY_MS);
        return;
      }
      if (had && reading.got && sameThread(had, reading.got)) return;
      show();
      // Only a new message scrolls, so a redraw never pulls someone reading back down.
      if (had?.messages.length !== reading.got?.messages.length) newest();
      if (newChatShown(p.id) && state.selected === p.id && el.isConnected) markSeen();
    });
  }

  function newest() {
    const down = () => void (before.scrollTop = before.scrollHeight);
    down();
    // A picture has no height until it loads.
    for (const pic of before.querySelectorAll<HTMLImageElement>(".dm-picture img")) if (!pic.complete) pic.addEventListener("load", down, { once: true });
  }

  /** On screen and in front is read; a window in the background leaves it unread. */
  function markSeen() {
    if (!past?.got || marking || document.visibilityState !== "visible" || !document.hasFocus()) return;
    const { with: other, got } = past;
    const upTo = readUpTo(got.messages, got.me, read.get(other));
    if (upTo === null) return;
    marking = true;
    void markReadWith(p.id, other, upTo).then((ok) => {
      if (ok) read.set(other, upTo);
      // One that wasn't saved is tried again by a later draw, not at once.
      setTimeout(() => {
        marking = false;
        if (newChatShown(p.id)) render();
      }, ok ? 0 : RETRY_MS);
    });
  }

  function drawSend() {
    const there = shared() ? groupNamed() : undefined;
    goes.textContent = !to.length || (to.length === 1 && to[0].kind === "person") ? ""
      : to[0].kind === "channel" ? `Goes in ${label(to[0])}.`
      : to[0].kind === "group" ? `Goes in ${to[0].name}. ${readers(p, channelsOf(p.id).channels.find((c) => c.id === to[0].id)?.people, "Its people and the project's agents can read it.")}`
      : !shared() ? "Each person gets their own direct message."
      : `${there ? `Goes in ${there.name}, the group you already have with them.` : "Starts a group with them."} ${readers(p, ids(), "You, they and the project's agents can read it.")}`;
    text.readOnly = name.readOnly = find.readOnly = sending;
    sendButton.disabled = sending || !to.length || !text.value.trim();
    sendButton.textContent = sending ? "Sending…" : "Send";
  }

  function draw() {
    tags.replaceChildren(...to.map((r) => {
      const x = h("button", { type: "button", class: "new-chat-untag", "aria-label": `Remove ${label(r)}` }, "×");
      x.disabled = sending;
      x.addEventListener("click", () => drop(r));
      return h("span", { class: "new-chat-tag" }, face(r), label(r), x);
    }));
    find.placeholder = to.length ? "" : "A person, group or #channel";
    name.hidden = !shared();
    drawOptions();
    drawPast();
    drawSend();
  }

  /** Send in `channel`; why it didn't go, or null. */
  async function sendIn(channel: string, words: string): Promise<string | null> {
    const of = JSON.stringify([channel, words]);
    if (press.of !== of) press = { of, id: newMessageId() };
    if (await sendMessage(p, words, undefined, false, words, [], channel, press.id, false, true)) {
      press = { of: "", id: "" };
      used("message_sent");
      return null;
    }
    // Said here, not under the message box, which didn't send it.
    const why = chat.sendError.get(p.id) ?? "Yoke couldn't send that.";
    chat.sendError.delete(p.id);
    return why;
  }

  /** Send to those chosen. Why it didn't go, or how to show where it went. */
  async function sendAll(words: string): Promise<string | (() => void)> {
    const [first] = to;
    if (first.kind !== "person" || shared()) {
      // Made once: after a send that failed, the next press finds it here.
      const channel = first.kind !== "person" ? first.id
        : (groupNamed() ?? await makeGroup(p.id, cleanChannelName(name.value) || nameFor(to.map((r) => r.name), channelsOf(p.id).channels.map((c) => c.name)), ids())).id;
      return await sendIn(channel, words) ?? (() => showChannel(p.id, channel));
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
    return () => {
      closeThreadList();
      if (alone) openDm(p.id, first.id);
      else render();
    };
  }

  const field = h("div", { class: "new-chat-to" }, h("span", { class: "muted", "aria-hidden": "true" }, "To:"), tags, find, list);
  const form = h("form", {}, field, none, name, before, goes, text, sendKeyHint(), problem, h("div", { class: "new-chat-actions" }, sendButton));
  const el = h("section", { class: "new-chat-page", "aria-label": "New chat" }, h("h2", {}, "New chat"), form);

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (sendButton.disabled) return;
    sending = true;
    listing = false;
    problem.textContent = "";
    draw();
    void sendAll(text.value.trim()).catch((e) => plainSentence(call, e, { from: "Yoke", failed: "Yoke couldn't send that." })).then((went) => {
      sending = false;
      // They may have gone elsewhere meanwhile, and stay there.
      const here = newChatShown(p.id) && state.selected === p.id && el.isConnected;
      if (typeof went === "string") {
        problem.textContent = went;
        if (!here) toast("Your message in New chat wasn't sent. It's still there, with why.", { plain: true });
        return draw();
      }
      to = [];
      text.value = name.value = find.value = "";
      draw();
      if (here) went();
    });
  });
  find.addEventListener("input", () => {
    listing = true;
    active = 0;
    drawOptions();
  });
  find.addEventListener("focus", () => {
    listing = !to.length || !!find.value;
    drawOptions();
  });
  find.addEventListener("blur", () => {
    listing = false;
    drawOptions();
  });
  // A press on a choice, or beside the field, leaves the keyboard in it.
  field.addEventListener("mousedown", (e) => {
    if (e.target === find || (e.target as Element).closest("button")) return;
    e.preventDefault();
    find.focus();
  });
  find.addEventListener("keydown", (e) => {
    if (composing(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      if (options.length && (find.value.trim() || !to.length)) pick(options[active]);
      else if (to.length && !find.value.trim()) text.focus();
    } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !sending) {
      e.preventDefault();
      if (listing && options.length) active = (active + (e.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
      listing = true;
      drawOptions();
    } else if (e.key === "Backspace" && !find.value && to.length) drop(to[to.length - 1]);
    else if (e.key === "Escape" && listing && options.length) {
      e.preventDefault();
      e.stopPropagation();
      listing = false;
      drawOptions();
    }
  });
  name.addEventListener("input", drawSend);
  // Return there would press Send.
  name.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || composing(e)) return;
    e.preventDefault();
    text.focus();
  });
  text.addEventListener("input", drawSend);
  text.addEventListener("keydown", (e) => {
    if (!sendsNow(e)) return;
    e.preventDefault();
    if (!e.repeat) form.requestSubmit();
  });

  return {
    el, find,
    sync(now) {
      p = now;
      // Off the page, the list went back to its oldest.
      if (!el.isConnected) queueMicrotask(newest);
      if (sending) return;
      const all = recipients(p);
      // Someone who left, or a channel that went, goes from the field; a new name shows.
      const still = to.flatMap((r) => all.find((x) => x.kind === r.kind && x.id === r.id) ?? []);
      if (JSON.stringify(still) !== JSON.stringify(to)) {
        to = still;
        return draw();
      }
      drawPast();
      markSeen();
      drawSend();
      if (listing && JSON.stringify(matching(all, to, find.value)) !== JSON.stringify(options)) drawOptions();
    },
  };
}
