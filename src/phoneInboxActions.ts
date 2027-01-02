import { call, state } from "./app";
import { firstLine } from "./attention";
import { APPROVED, commentTicket, unblockPlan, type BeadDetail } from "./boardLogic";
import { chat, savedThread, sendMessage, sendToLead, tellConcierge, threadTurns } from "./chat";
import { channelOfMessage, forChosenPeople } from "./components/channelsPanel";
import { askCard, approvalMessage, mergePrs, taskCard } from "./inboxCardLogic";
import type { InboxItem } from "./inboxLogic";
import { fitsRow, phoneInboxText, type PhoneInboxEntry } from "./phoneInboxLogic";
import { approveTaskDetail } from "./components/inboxCard";
import { peopleOnly } from "./logic";
import { hostOnlyIds } from "./imessageLogic";
import { eventKey, stripMarkers } from "./thread";
import { encodeReply } from "./replyLogic";
import { sourceOf } from "./replySources";
import { cardLines, cardTurns, encodeCardChat, type CardChat } from "./cardChatLogic";
import { dmLists, dmName, refreshDms } from "./dm";
import { deliveryOf, readUpTo, type DmInboxItem, type DmThread } from "./dmLogic";

type Action = PhoneInboxEntry["actions"][number];
type PrCheck = { repo: string | null; number: number; state: string | null };
type PrChecks = PrCheck[] | "many" | null;
const details = new Map<string, { value?: BeadDetail; error?: string; loading: boolean; checks?: PrChecks }>();
type Source = { kind: "task"; project: string; key: string } | { kind: "dm"; project: string; with: string }
  | { kind: "chat"; item: Omit<InboxItem, "text">; event: string; section: string; card?: string };
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const OPENED = "yoke.phoneInbox.opened";
function remembered(store: Store | undefined): { id: string; source: Source }[] {
  try { const value = JSON.parse(store?.getItem(OPENED) ?? "[]"); return Array.isArray(value) ? value.filter((v) => typeof v?.id === "string" && v.source).slice(-32) : []; }
  catch { return []; }
}
/** Only identifiers and sender metadata are remembered; bodies are reread from the Mac. */
export function rememberPhoneInbox(entry: PhoneInboxEntry, store: Store | undefined = globalThis.localStorage): void {
  if (!entry.source) return;
  try { store?.setItem(OPENED, JSON.stringify([...remembered(store).filter((v) => v.id !== entry.id), { id: entry.id, source: entry.source }].slice(-32))); } catch { /* A full store can still serve this window's live view. */ }
}
export function releasePhoneInbox(id: string): void {
  if (id.startsWith("task:")) details.delete(id.slice(5));
  if (id.startsWith("dm:")) {
    const key = id.slice(3), cache = conversations.get(key);
    if (cache) ++cache.turn;
    conversations.delete(key);
  }
}
export function forgetPhoneInbox(store: Store | undefined = globalThis.localStorage): void {
  details.clear();
  for (const cache of conversations.values()) ++cache.turn;
  conversations.clear();
  store?.removeItem(OPENED);
}
export function restorePhoneInbox(id: string, store: Store | undefined = globalThis.localStorage): PhoneInboxEntry | null {
  const source = remembered(store).find((v) => v.id === id)?.source;
  if (!source) return null;
  let entry: PhoneInboxEntry | null = null;
  if (source.kind === "chat") {
    const item = source.item;
    const p = item && state.projects.find((p) => p.id === item.project);
    const e = p && savedThread(p.id)?.find((e) => "id" in e && e.id === item.key && eventKey(e) === source.event && "text" in e);
    if (e && "text" in e) entry = phoneChat({ ...item, projectName: p!.name, at: e.at, text: e.text }, source.section, source.card ? { card: source.card, about: stripMarkers(e.text).slice(0, 400) } : null);
  } else {
    const p = state.projects.find((p) => p.id === source.project);
    if (!p) return null;
    if (source.kind === "task" && typeof source.key === "string") entry = phoneTask(p.id, source.key, "Task", "Tasks that need you");
    if (source.kind === "dm") {
      const conversation = dmLists.get(p.id)?.conversations.find((c) => c.with === source.with);
      if (conversation) entry = phoneDm({ project: p.id, projectName: p.name, with: source.with, who: dmName(p.id, source.with), text: conversation.last.text, at: conversation.last.when, unread: conversation.unread });
    }
  }
  return entry?.id === id ? entry : null;
}

/** Whether `project` has no agents, so no project lead to tell or ask. */
const noAgents = (project: string) => {
  const p = state.projects.find((p) => p.id === project);
  return !!p && peopleOnly(p, state.status.get(project));
};

async function namedChecks(project: string, value: BeadDetail): Promise<PrChecks> {
  const card = taskCard(unblockPlan(value.bead, new Map([[value.bead.id, value.bead]]), value.comments, true, undefined, noAgents(project)));
  const prs = card ? mergePrs(card) : null;
  if (!prs) return null;
  if (prs.length > 5) return "many";
  return Promise.all(prs.map(async (pr) => {
    const info = await call<{ repo?: string; state: string | null }>("pull_request", { id: project, ...pr }).catch(() => null);
    return { ...pr, repo: info?.repo ?? pr.repo, state: info?.state ?? null };
  }));
}

const canApprove = (checks: PrChecks | undefined) => checks === null || (Array.isArray(checks) && checks.every((c) => c.state) && (checks.length !== 1 || checks[0].state === "open"));

export function phoneTask(project: string, id: string, title: string, section: string, approved?: () => void, at?: number): PhoneInboxEntry {
  const key = `${project}:${id}`;
  const read = details.get(key);
  const detail = read?.value;
  const card = detail ? taskCard(unblockPlan(detail.bead, new Map([[id, detail.bead]]), detail.comments, true, undefined, noAgents(project))) : null;
  const actions: Action[] = [{ id: "read", label: "Refresh task", run: async () => {
    if (details.get(key)?.loading) throw new Error("This task is still being read from the Mac.");
    const next = { ...details.get(key), loading: true };
    details.set(key, next);
    try {
      const value = await call<BeadDetail>("bead_show", { id: project, bead: id });
      Object.assign(next, { value, checks: await namedChecks(project, value), error: undefined });
    } catch {
      Object.assign(next, { error: "This task couldn't be read. Try again shortly." });
      throw new Error(next.error);
    } finally { next.loading = false; }
  } }];
  const comment = async (text: string) => {
    const p = state.projects.find((p) => p.id === project);
    if (!p || !detail) throw new Error("The task isn't ready. Open its latest copy.");
    const actor = await call<string>("bead_write", { id: project, bead: id, write: { kind: "comment", text } });
    const reached = noAgents(project) || await tellConcierge(p, commentTicket(detail.bead, actor, text)).catch(() => false);
    try {
      const value = await call<BeadDetail>("bead_show", { id: project, bead: id });
      const checks = await namedChecks(project, value);
      if (details.get(key) === read) details.set(key, { value, checks, loading: false });
    } catch {
      if (details.get(key) === read) details.delete(key);
      throw new Error("The comment was saved, but the task couldn't be read again. Refresh it before sending anything again.");
    }
    if (!reached) {
      throw new Error("The comment was saved, but the project lead wasn't told. Check the task before sending it again.");
    }
  };
  if (detail) actions.push({ id: "comment", label: "Comment", text: true, run: comment });
  if (card?.approve && detail && !read?.loading && !read?.error && canApprove(read?.checks)) actions.push({ id: "approve", label: "Approve", run: async () => {
    // A task's note can change while the phone is offline or while GitHub is being read.
    const fresh = await call<BeadDetail>("bead_show", { id: project, bead: id });
    if (JSON.stringify(fresh) !== JSON.stringify(detail)) {
      if (details.get(key) === read) details.delete(key);
      throw new Error("This task changed. Read its latest note before approving.");
    }
    const checks = await namedChecks(project, fresh);
    if (!canApprove(checks) || JSON.stringify(checks) !== JSON.stringify(read?.checks)) throw new Error("The pull requests changed. Refresh the task before approving.");
    const p = state.projects.find((p) => p.id === project);
    if (!p) throw new Error("The project is no longer available on the Mac.");
    const receipt = await approveTaskDetail(p, detail);
    if (details.get(key) === read) details.set(key, { value: { ...detail, comments: [...detail.comments, { author: receipt.actor, text: APPROVED, created_at: null }] }, checks, loading: false });
    if (!receipt.reached) throw new Error(receipt.note);
    approved?.();
  } });
  return {
    id: `task:${project}:${id}`, project: state.projects.find((p) => p.id === project)?.name ?? project,
    source: { kind: "task", project, key: id } satisfies Source,
    section, from: section === "Merge approvals" ? "Approval" : "Task", ...(at === undefined ? {} : { at }),
    ...(card?.recommended ? { line: card.recommend } : {}),
    title: detail?.bead.title ?? title, body: detail
      ? [detail.bead.description, ...detail.comments.map((c) => `${c.author}: ${c.text}`), read?.checks === "many" ? "More than 5 pull requests, too many to check here. Discuss them before approving." : Array.isArray(read?.checks) ? "Pull requests it names:\n" + read.checks.map((c) => `${c.repo ?? "PR"} #${c.number} · ${c.state ?? "GitHub didn't confirm it for this project"}`).join("\n") : "", read?.error].filter(Boolean).join("\n\n")
      : read?.error ?? (read?.loading ? "Reading the task and its comments from the Mac…" : "Open this item to read the task and its comments from the Mac."),
    actions,
    canMarkRead: !!detail && !card?.approve && !read?.loading && !read?.error,
    version: detail ? JSON.stringify([detail, read?.checks]) : undefined,
    refresh: () => state.projects.some((p) => p.id === project) ? phoneTask(project, id, title, section, approved, at) : null,
  };
}

export function phoneChat(item: InboxItem, section: string, discussion: CardChat | null = null): PhoneInboxEntry | null {
  const privateIds = () => hostOnlyIds(savedThread(item.project) ?? []);
  const isPrivate = () => privateIds().has(item.key.split("#")[0]!);
  if (isPrivate()) return null;
  const hidden = privateIds();
  const { text: _text, ...metadata } = item;
  const card = askCard(item.text);
  const conversation = discussion ?? { card: `ask:${item.project}:${item.key}`, about: `${item.who} asks: ${stripMarkers(item.text).slice(0, 400)}` };
  const origin = [...(savedThread(item.project) ?? [])].reverse().find((e) => "id" in e && e.id === item.key && "text" in e && e.text === item.text);
  const history = (section === "Needs you" || origin?.type === "agent_chat") ? cardLines(cardTurns(threadTurns(item.project), conversation.card).filter((turn) => !hidden.has(turn.id))).map((line) => `${line.who}: ${line.text}`).join("\n\n") : "";
  const asks = section === "Needs you";
  // The card leaves code out, so a question with some is read in full first.
  const quick = asks && !discussion && !item.text.includes("```") && card.approve && fitsRow(card.needs) && (!card.recommended || fitsRow(card.recommend));
  const words = firstLine(phoneInboxText(stripMarkers(item.text)), 160);
  const send = async (text: string, approve = false) => {
    if (isPrivate()) throw new Error("This item is available only on the Mac.");
    const p = state.projects.find((p) => p.id === item.project);
    if (!p) throw new Error("This project is no longer on the Mac.");
    const channel = await channelOfMessage(p.id, item.key);
    if (isPrivate()) throw new Error("This item is available only on the Mac.");
    if (channel === null) throw new Error("The message's channel couldn't be read. Nothing was sent.");
    let ok: boolean;
    // Agent-log lines have no chat quote row; keep their comments in the source discussion.
    if (!approve && (section === "Needs you" || origin?.type === "agent_chat")) {
      const context = encodeCardChat(conversation);
      ok = await sendToLead(p, text, context, channel && !forChosenPeople(p.id, channel) ? false : channel);
    } else {
      const events = [...(savedThread(p.id) ?? [])];
      const source = [...events].reverse().find((e) => "id" in e && e.id === item.key && "text" in e && e.text === item.text);
      const reference = source ? sourceOf(events, source) : null;
      if (!approve && !reference) throw new Error("The original message couldn't be read. Nothing was sent.");
      const context = !approve && reference ? encodeReply(reference) : undefined;
      ok = await sendMessage(p, text, context, false, undefined, [], channel);
    }
    if (!ok) {
      throw new Error(chat.sendError.get(p.id) ?? "The reply wasn't sent. Check the conversation before trying again.");
    }
  };
  return {
    id: `${section === "Needs you" ? "card" : "chat"}:${item.project}:${item.key}`, project: item.projectName, section, title: `${item.who}: ${words}`,
    ...(asks ? { from: `${item.who} asks`, ask: quick ? card.needs : words, ...(card.recommended ? { line: card.recommend } : {}) } : { ask: item.who, line: words }),
    at: item.at,
    ...(origin && origin.type !== "agent_chat" ? { chat: { project: item.project, message: item.key.split("#")[0]! } } : {}),
    source: origin ? { kind: "chat", item: metadata, event: eventKey(origin), section, ...(discussion ? { card: discussion.card } : {}) } satisfies Source : undefined,
    body: [stripMarkers(item.text), history ? `Discussion:\n${history}` : ""].filter(Boolean).join("\n\n"),
    version: JSON.stringify([item.at, origin ? eventKey(origin) : null]),
    actions: [
      ...(section === "Needs you" && !discussion && card.approve ? [{ id: "approve", label: "Approve", ...(quick ? { quick: true as const } : {}), run: () => send(approvalMessage(item.asker, card), true) }] : []),
      { id: "comment", label: "Comment", text: true, run: (text) => send(text) },
    ],
    refresh: () => {
      if (!state.projects.some((p) => p.id === item.project)) return null;
      if (!origin) return phoneChat(item, section, discussion);
      const live = savedThread(item.project)?.find((e) => eventKey(e) === eventKey(origin));
      return live && "text" in live ? phoneChat({ ...item, text: live.text, at: live.at }, section, discussion) : null;
    },
  };
}

interface Conversation { value?: DmThread; stamp: string; turn: number; loading: boolean; at: number; error?: string }
const conversations = new Map<string, Conversation>();

/** Only an open conversation is read; an Inbox preview never causes a history read. */
export function phoneDm(item: DmInboxItem, watch = false): PhoneInboxEntry {
  const key = `${item.project}:${item.with}`;
  const source = dmLists.get(item.project)?.conversations.find((c) => c.with === item.with);
  const cache: Conversation = conversations.get(key) ?? { stamp: "", turn: 0, loading: false, at: 0 };
  const stamp = source ? JSON.stringify([source.last.id, source.last.delivered, source.last.when]) : "";
  conversations.set(key, cache);
  const read = async () => {
    const turn = ++cache.turn;
    cache.loading = true;
    try {
      const value = await call<DmThread>("dm_conversation", { id: item.project, with: item.with });
      if (cache.turn === turn) Object.assign(cache, { value, stamp, at: Date.now(), error: undefined });
    } catch {
      if (cache.turn === turn) cache.error = "The conversation couldn't be read. Refresh it to try again.";
      throw new Error("The conversation couldn't be read. Refresh it to try again.");
    } finally { if (cache.turn === turn) cache.loading = false; }
  };
  if (watch && cache.value && source && (cache.stamp !== stamp || Date.now() - cache.at > 4_000) && !cache.loading) void read().catch(() => {});
  // An open editor keeps its history while rereading; only a current copy can mark read.
  const thread = watch ? cache.value : undefined;
  const at = thread ? readUpTo(thread.messages, thread.me) : null;
  return {
    id: `dm:${item.project}:${item.with}`, project: item.projectName, section: "Direct messages", title: `${item.who}: ${firstLine(phoneInboxText(item.text), 160)}`,
    ask: item.who, line: firstLine(phoneInboxText(item.text), 160), at: item.at,
    source: { kind: "dm", project: item.project, with: item.with } satisfies Source,
    body: [thread ? thread.messages.map((m) => {
      const who = thread.me && m.from === thread.me ? "You" : m.from === item.with ? item.who : "Message";
      const known = deliveryOf(m, thread.me);
      const receipt = known === "Not delivered yet" ? "Delivery not confirmed" : known;
      return `${who}${receipt ? ` · ${receipt}` : ""}:\n${m.text}`;
    }).join("\n\n") : item.text, cache.error].filter(Boolean).join("\n\n"),
    version: thread ? JSON.stringify([thread.me, thread.messages.map((m) => [m.id, m.when, m.delivered])]) : stamp,
    actions: [
      { id: "read", label: "Refresh conversation", run: read },
      ...(thread && cache.stamp === stamp && at !== null ? [{ id: "seen", label: "Mark read", run: async () => { await call("dm_read", { id: item.project, with: item.with, at }); await refreshDms(); } }] : []),
      ...(thread ? [{ id: "comment", label: "Reply", text: true as const, run: async (text: string) => {
        ++cache.turn;
        cache.loading = false;
        await call("dm_send", { id: item.project, to: item.with, text });
        try { await read(); } catch { throw new Error("Your reply was saved on the Mac, but its conversation couldn't be read. Refresh it before sending again."); }
        await refreshDms();
      } }] : []),
    ],
    refresh: () => state.projects.some((p) => p.id === item.project) && dmLists.get(item.project)?.conversations.some((c) => c.with === item.with) ? phoneDm(item, true) : null,
  };
}
