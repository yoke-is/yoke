import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { ProjectLog, TEXT_MAX } from "../src/projectLog";
import { BACK_EVENTS, CACHE_CHARS, type Context, type Person, StreamView } from "../src/streamView";

// What a viewer may page through, and what a stream keeps, don't depend on what the redactor hides:
// these tests give it nothing to hide, so they run without its WebAssembly build.
vi.mock("../src/redact", () => ({
  redact: (text: string) => text,
  placeholder: (kind: string, count: number) => `\uE000${kind[0]}${count}\uE001`,
}));

const HOST = "user_hollis";
const host: Person = { id: HOST, name: "Hollis Quent", role: "owner" };
const ctx: Context = { level: "full", host, members: [host], project: "Launch" };
let n = 0;
const rid = () => `req${String(++n).padStart(16, "0")}`;

function withLog<T>(run: (log: ProjectLog) => T | Promise<T>): Promise<T> {
  return runInDurableObject(env.CREDITS.get(env.CREDITS.newUniqueId()), (_, state) => run(new ProjectLog(state.storage, {}, () => HOST, () => {})));
}

const say = (log: ProjectLog, text: string) => log.post({ user: HOST }, rid(), { text }, () => true);

it("reads the log's events from no further back than a viewer may read", () =>
  withLog((log) => {
    for (let i = 0; i < BACK_EVENTS + 300; i++) say(log, `Message ${i}`);
    const view = new StreamView(log, "s1");
    const oldest = log.head() - BACK_EVENTS + 1;
    let first: number | undefined;
    let count = 0;
    for (let since = 0; ;) {
      const page = view.since(ctx, since);
      // Only the first page, asked from before the window, left anything out.
      expect(page.truncated).toBe(since === 0 ? true : undefined);
      first ??= page.events[0].seq;
      count += page.events.length;
      if (!page.more) break;
      since = page.seq;
    }
    expect(first).toBe(oldest);
    expect(count).toBe(BACK_EVENTS);
    // A viewer already inside the window, even at its first event, reads from where it asked.
    expect(view.since(ctx, oldest - 1).truncated).toBeUndefined();
    expect(view.since(ctx, oldest - 2).truncated).toBe(true);
    expect(view.since(ctx, log.head() - 3).events.map((e) => e.data.text)).toEqual([`Message ${BACK_EVENTS + 297}`, `Message ${BACK_EVENTS + 298}`, `Message ${BACK_EVENTS + 299}`]);
  }));

it("pages a channel's messages back to the oldest a viewer may read, and no further", () =>
  withLog((log) => {
    for (let i = 0; i < BACK_EVENTS + 250; i++) say(log, `Message ${i}`);
    const view = new StreamView(log, "s1");
    const floor = log.head() - BACK_EVENTS;
    const seen: number[] = [];
    let before = Number.MAX_SAFE_INTEGER;
    for (let pages = 0; pages < 50; pages++) {
      const { messages, more } = view.messages(ctx, "general", before);
      seen.unshift(...messages.map((m) => m.seq));
      if (!more) break;
      before = messages[0].seq;
    }
    expect(seen).toHaveLength(BACK_EVENTS);
    expect(seen[0]).toBe(floor + 1);
    expect(view.messages(ctx, "general", floor + 1)).toEqual({ messages: [], more: false });
    expect(view.messages(ctx, "general", 1)).toEqual({ messages: [], more: false });
    // Past the window, a channel that doesn't exist is still refused as one.
    expect(() => view.messages(ctx, "no-such-channel", 1)).toThrow("no_channel");
  }));

it("says the next page is the last when it reaches the window's first message exactly", () =>
  withLog((log) => {
    for (let i = 0; i < BACK_EVENTS + 100; i++) say(log, `Message ${i}`);
    const view = new StreamView(log, "s1");
    const floor = log.head() - BACK_EVENTS;
    const page = view.messages(ctx, "general", floor + 101);
    expect(page.messages.map((m) => m.seq)).toEqual(Array.from({ length: 100 }, (_, i) => floor + 1 + i));
    expect(page.more).toBe(false);
  }));

it("sends a task's changes only from the window, and says how many earlier ones it left out", () =>
  withLog((log) => {
    const { id } = log.createTask({ user: HOST }, { title: "Ship it" }).body as { id: string };
    for (let i = 0; i < BACK_EVENTS + 40; i++) log.changeTask({ user: HOST }, id, { notes: `note ${i}`, title: `Ship it ${i}` });
    const view = new StreamView(log, "s1");
    const { changes, earlier, task } = view.taskWithChanges(ctx, id);
    expect(changes).toHaveLength(BACK_EVENTS);
    expect(earlier).toBe(41);
    expect(changes[0].seq).toBe(log.head() - BACK_EVENTS + 1);
    expect(task.title).toBe(`Ship it ${BACK_EVENTS + 39}`);
  }));

it("keeps about CACHE_CHARS characters of projected events, however few events that is", () =>
  withLog((log) => {
    const long = (i: number) => `${i} `.padEnd(TEXT_MAX - 100, "x");
    const count = Math.ceil((2 * CACHE_CHARS) / TEXT_MAX);
    for (let i = 0; i < count; i++) say(log, long(i));
    const view = new StreamView(log, "s1");
    const first = new Map<number, unknown>();
    for (let since = 0; ;) {
      const page = view.since(ctx, since);
      for (const e of page.events) first.set(e.seq, e);
      if (!page.more) break;
      since = page.seq;
    }
    expect(first.size).toBe(count);
    const kept = view as unknown as { events: Map<number, unknown>; eventChars: number };
    expect(kept.eventChars).toBeLessThanOrEqual(CACHE_CHARS);
    expect(kept.eventChars).toBeGreaterThan(CACHE_CHARS - 2 * TEXT_MAX);
    expect(kept.events.size).toBeLessThan(count);
    // The oldest were let go and are projected again; the newest come from the cache.
    const again = view.since(ctx, log.head() - 1).events[0];
    expect(again).toBe(first.get(log.head()));
    const oldest = view.since(ctx, 0).events[0];
    expect(oldest).not.toBe(first.get(oldest.seq));
    expect(oldest).toEqual(first.get(oldest.seq));
  }));
