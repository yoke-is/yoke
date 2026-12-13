// `@grok` and other Plow-chat bots: the composer route, autocomplete and the
// send → poll exchange. No DOM: the chat thread renders the events.

import { GROK_TARGET } from "./grok";

export interface BotSettings {
  aliases: Record<string, string>;
  plow_home: string | null;
}

export interface BotSent {
  chat: string;
  baseline: string | null;
  sent_uid: string | null;
  outcome_unknown: boolean;
}

export interface BotMessage {
  uid: string;
  body: string;
  sender: unknown;
  created_at: string | null;
}

export type BotRoute =
  | { kind: "bot"; alias: string; body: string }
  /** `@grok…` with no such alias configured: point at Add agent, never fail silently. */
  | { kind: "setup"; alias: string };

const MENTION = /^@([A-Za-z0-9_-]+)(?:\s+|$)/;

/**
 * Where a composer message goes if it starts with a bot mention, or null when
 * it is not for a bot (the kitchen router handles `@AP` and plain text).
 */
export function routeBot(text: string, settings: BotSettings): BotRoute | null {
  const m = MENTION.exec(text.trimStart());
  if (!m) return null;
  const alias = m[1].toLowerCase();
  const body = text.trimStart().slice(m[0].length).trim();
  if (Object.hasOwn(settings.aliases, alias)) return { kind: "bot", alias, body };
  if (alias.startsWith("grok")) return { kind: "setup", alias };
  return null;
}

export type Suggestion =
  /** `detail`: what the alias reaches, "Plow chat" or "Grok". */
  | { kind: "alias"; alias: string; label: string; insert: string; detail: string }
  | { kind: "setup"; label: string };

/** Autocomplete for an `@…` prefix the user is typing (without the `@`). */
export function botSuggestions(prefix: string, settings: BotSettings): Suggestion[] {
  const p = prefix.toLowerCase();
  const out: Suggestion[] = Object.keys(settings.aliases)
    .filter((a) => a.startsWith(p))
    .sort()
    .map((a) => {
      const detail = settings.aliases[a] === GROK_TARGET ? "Grok" : "Plow chat";
      return { kind: "alias", alias: a, label: `@${a} · ${detail}`, insert: `@${a} `, detail };
    });
  const grokConfigured = Object.keys(settings.aliases).some((a) => a.startsWith("grok"));
  if (!grokConfigured && ("grok".startsWith(p) || p.startsWith("grok"))) {
    out.push({ kind: "setup", label: "Add Grok with Add agent" });
  }
  return out;
}

/** A display name from Plow's `sender`, whatever its shape. */
export function senderName(sender: unknown, fallback: string): string {
  if (typeof sender === "string" && sender.trim()) return sender.trim();
  if (sender && typeof sender === "object") {
    const o = sender as Record<string, unknown>;
    for (const k of ["display_name", "name", "handle", "address"]) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  return fallback;
}

export const POLL_EVERY_MS = 4000;
/** No reply yet after this: say so in the thread, keep listening. */
export const QUIET_AFTER_MS = 2 * 60 * 1000;
/** Stop polling after this. */
export const GIVE_UP_AFTER_MS = 10 * 60 * 1000;

export type BotEvent =
  | { kind: "sent"; alias: string; sent: BotSent }
  | { kind: "reply"; alias: string; message: BotMessage; from: string }
  | { kind: "quiet"; alias: string }
  | { kind: "gave_up"; alias: string; replies: number }
  | { kind: "error"; alias: string; message: string; notConfigured: boolean };

export interface BotDeps {
  call: <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

function notConfigured(message: string): boolean {
  return /isn't set up|tool not found: plow|no such chat/i.test(message);
}

/**
 * Send `body` to bot `alias` and report its replies as they land. Stops when
 * `cancelled()` turns true, or `GIVE_UP_AFTER_MS` after sending.
 */
export async function runBotExchange(
  alias: string,
  body: string,
  deps: BotDeps,
  emit: (e: BotEvent) => void,
  cancelled: () => boolean = () => false,
): Promise<void> {
  let sent: BotSent;
  try {
    sent = await deps.call<BotSent>("bot_send", { alias, text: body });
  } catch (e) {
    const message = errText(e);
    emit({ kind: "error", alias, message, notConfigured: notConfigured(message) });
    return;
  }
  emit({ kind: "sent", alias, sent });
  const start = deps.now();
  const seen = new Set<string>();
  let quietShown = false;
  let lastError: string | null = null;
  while (!cancelled()) {
    await deps.sleep(POLL_EVERY_MS);
    if (cancelled()) return;
    try {
      const after = [sent.sent_uid, sent.baseline].filter((x): x is string => x !== null);
      const msgs = await deps.call<BotMessage[]>("bot_poll", { alias, after });
      lastError = null;
      for (const m of msgs) {
        if (seen.has(m.uid)) continue;
        seen.add(m.uid);
        emit({ kind: "reply", alias, message: m, from: senderName(m.sender, `@${alias}`) });
      }
    } catch (e) {
      const message = errText(e);
      if (message !== lastError) emit({ kind: "error", alias, message, notConfigured: notConfigured(message) });
      lastError = message;
    }
    const elapsed = deps.now() - start;
    if (!quietShown && seen.size === 0 && elapsed >= QUIET_AFTER_MS) {
      quietShown = true;
      emit({ kind: "quiet", alias });
    }
    if (elapsed >= GIVE_UP_AFTER_MS) {
      emit({ kind: "gave_up", alias, replies: seen.size });
      return;
    }
  }
}

/** The thread's one-line text for an event that isn't a reply. */
export function eventLine(e: BotEvent): string {
  switch (e.kind) {
    case "sent":
      return e.sent.outcome_unknown
        ? `Plow lost track of the send to @${e.alias}; it may not have gone. Watching the chat for a reply.`
        : `Sent to @${e.alias}. Waiting for a reply…`;
    case "quiet":
      return `No reply from @${e.alias} yet. Still listening.`;
    case "gave_up":
      return e.replies
        ? `Stopped listening to @${e.alias} after 10 minutes.`
        : `No reply from @${e.alias} in 10 minutes. Plow may not be returning the bot's replies to a read.`;
    case "error":
      return e.notConfigured ? `@${e.alias} can't be reached: ${e.message}. Check Settings.` : `@${e.alias}: ${e.message}`;
    case "reply":
      return e.message.body;
  }
}
