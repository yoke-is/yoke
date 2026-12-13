// Grok through xAI's API: which aliases are Grok agents, the thread context a question
// carries, and the one-request exchange. No DOM: the chat thread renders the events.

import type { BotDeps, BotEvent, BotSettings } from "./bots";
import { stripMarkers, type Turn } from "./thread";

/** What `bots.json` maps an alias to when it is a Grok agent rather than a Plow chat. */
export const GROK_TARGET = "xai";
export const GROK_NAME = "Grok";
export const CONSOLE_URL = "https://console.x.ai/team/default/api-keys";

export function isGrok(settings: BotSettings, alias: string): boolean {
  return Object.hasOwn(settings.aliases, alias) && settings.aliases[alias] === GROK_TARGET;
}

/** How a bot's reply says where it came from: "via xAI" for Grok, else "via Plow". */
export function botVia(settings: BotSettings, alias: string): string {
  return isGrok(settings, alias) ? "via xAI" : "via Plow";
}

export type GrokKey = { state: "ready"; source: "keychain" | "1password" } | { state: "missing"; console: string; vault_item: string };

export interface GrokMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** How many earlier turns go along, and how much of the thread at most, in UTF-8 bytes (what
 *  the backend's request cap counts). */
export const CONTEXT_TURNS = 12;
export const CONTEXT_BYTES = 24_000;
const bytes = (s: string) => new TextEncoder().encode(s).length;
const PER_LINE = 4_000;

/** A line as Grok reads it: without Yoke's markers, cut at PER_LINE. */
const clip = (raw: string) => {
  const s = stripMarkers(raw);
  return s.length > PER_LINE ? `${s.slice(0, PER_LINE)}…` : s;
};

/**
 * The request for `body` sent to Grok as `@alias` in project `project`: a system line, the
 * thread's recent turns (Grok's own answers as its turns, everyone else's quoted with
 * their name), then the question. The oldest turns drop first past `CONTEXT_BYTES`.
 */
export function grokMessages(earlier: Turn[], alias: string, body: string, project: string): GrokMessage[] {
  const system: GrokMessage = {
    role: "system",
    content: `You are Grok, an AI agent the user added as @${alias} to ${project ? `their Yoke project "${project}"` : "Yoke"}. Yoke is a desktop app where a person works with several AI agents in one chat thread. Earlier lines of the thread come first, each quoted with who wrote it; answer the user's last message. Reply in Markdown, briefly unless asked for more.`,
  };
  const turnLines = (t: Turn): GrokMessage[] => {
    if (t.posted) return t.replies.map((r) => ({ role: "user", content: `[Concierge] ${clip(r.text)}` }));
    const lines: GrokMessage[] = [{ role: "user", content: `[User to ${t.label || "the Concierge"}] ${clip(t.text)}` }];
    for (const r of t.replies) {
      if (r.note || !r.text.trim()) continue;
      if (t.bot === alias) lines.push({ role: "assistant", content: clip(r.text) });
      else lines.push({ role: "user", content: `[${r.from ?? (t.label || "Concierge")}] ${clip(r.text)}` });
    }
    return lines;
  };
  const kept: GrokMessage[][] = [];
  let size = 0;
  for (const t of earlier.slice(-CONTEXT_TURNS).reverse()) {
    const lines = turnLines(t);
    size += lines.reduce((n, m) => n + bytes(m.content), 0);
    if (size > CONTEXT_BYTES) break;
    kept.unshift(lines);
  }
  return [system, ...kept.flat(), { role: "user", content: body }];
}

function errText(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/** Ask Grok once; its answer (or why there is none) comes back as a bot event. */
export async function runGrokExchange(alias: string, messages: GrokMessage[], deps: Pick<BotDeps, "call">, emit: (e: BotEvent) => void): Promise<void> {
  try {
    const a = await deps.call<{ text: string; model: string }>("grok_ask", { messages });
    emit({ kind: "reply", alias, message: { uid: `grok-${alias}`, body: a.text, sender: GROK_NAME, created_at: null }, from: GROK_NAME });
  } catch (e) {
    // xAI's errors already say what to fix; "check Settings" would point the wrong way.
    emit({ kind: "error", alias, message: errText(e), notConfigured: false });
  }
}
