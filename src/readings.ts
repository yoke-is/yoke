// The host's answers to one-reading cards, as the Rust core saved them (readings.jsonl), and the
// calls that give, take back and retry one.
import { listen } from "@tauri-apps/api/event";
import { call, render } from "./app";
import { loadBeadIds } from "./chat";
import type { UiError } from "./logic";
import type { ReadingAnswer, ReadingCard, ReadingChoice } from "./readingLogic";

const answers = new Map<string, readonly ReadingAnswer[]>();
const loading = new Set<string>();
/** Projects whose answers may have changed during the read under way: read them once more. */
const again = new Set<string>();
/** Projects whose last read failed. */
const unread = new Set<string>();
/** Each project's card whose answer is being saved, by `cardKey`, and why its last one was refused. */
const busy = new Set<string>();
const problems = new Map<string, string>();
/** How many times an action set each project's answers: a read that began before one is older. */
const written = new Map<string, number>();
let version = 0;
let listening = false;

const cardKey = (project: string, card: ReadingCard) => [project, card.message, card.at].join("|");

/** Changes whenever what a card draws from here does. */
export const readingsVersion = (): number => version;

function changed() {
  version++;
  render();
}

/** The project's answers; null until they're read, so a card isn't offered for answering twice. */
export function answersIn(project: string): readonly ReadingAnswer[] | null {
  if (!listening) {
    listening = true;
    void listen("readings-changed", () => {
      for (const id of new Set([...answers.keys(), ...unread])) void loadAnswers(id);
    });
  }
  if (!answers.has(project) && !loading.has(project) && !unread.has(project)) void loadAnswers(project);
  return answers.get(project) ?? null;
}

export const answersUnread = (project: string): boolean => unread.has(project);

export async function loadAnswers(project: string) {
  if (loading.has(project)) return void again.add(project);
  loading.add(project);
  const before = written.get(project);
  try {
    const read = await call<ReadingAnswer[]>("readings_list", { id: project });
    if (written.get(project) === before) answers.set(project, read);
    else again.add(project);
    unread.delete(project);
  } catch {
    unread.add(project);
  } finally {
    loading.delete(project);
  }
  changed();
  if (again.delete(project)) await loadAnswers(project);
}

export const readingBusy = (project: string, card: ReadingCard): boolean => busy.has(cardKey(project, card));
export const readingProblem = (project: string, card: ReadingCard): string | undefined => problems.get(cardKey(project, card));

async function act(project: string, card: ReadingCard, command: string, args: Record<string, unknown>) {
  const key = cardKey(project, card);
  if (busy.has(key)) return;
  busy.add(key);
  problems.delete(key);
  changed();
  try {
    answers.set(project, await call<ReadingAnswer[]>(command, { id: project, ...args }));
    written.set(project, (written.get(project) ?? 0) + 1);
    // The label came off or went back on: the card and the Board's mark follow.
    void loadBeadIds(project);
  } catch (e) {
    const { kind, message } = e as UiError;
    problems.set(key, kind === "refused" || kind === "stopped" ? message : "Couldn't save that. Try again.");
    void loadAnswers(project);
  } finally {
    busy.delete(key);
  }
  changed();
}

/** `proposal`: the Concierge's reading as the card shows it, which Agree records. */
export const answerReading = (project: string, card: ReadingCard, choice: ReadingChoice, proposal: string) =>
  act(project, card, "reading_answer", {
    card: { message: card.message, card_at: card.at, bead: card.bead, a: card.a.id, b: card.b.id },
    choice,
    proposal,
  });
export const undoReading = (project: string, card: ReadingCard, answer: string) => act(project, card, "reading_undo", { answer });
export const retryReading = (project: string, card: ReadingCard) => act(project, card, "reading_retry", {});
