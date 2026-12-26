// ARCI letters in chat: [A], [R], [C] or [I] before an @mention says why someone is addressed
// about a task. Each shows as a coloured letter square.

export const ARCI = { A: "Accountable", R: "Responsible", C: "Consulted", I: "Informed" } as const;
export type ArciLetter = keyof typeof ARCI;

/** What each role means on a task, as its ? explains it. Only Accountable and Informed people are
 *  told when a task is blocked or done (`tellArci`); a Consulted list sends nothing. */
export const ARCI_HELP: Record<ArciLetter, string> = {
  A: "Accountable: the one person who answers for the result. Yoke tells them when the task is blocked or done.",
  R: "Responsible: the agent or person doing the work. A task can't start until someone is Responsible for it.",
  C: "Consulted: people whose input the work should get. It's a note for whoever does the work; Yoke doesn't message them.",
  I: "Informed: people kept up to date. Yoke tells them when the task is blocked or done.",
};

/** The RACI heading's ? on a task. */
export const RACI_HELP = "RACI says who does what on this task: Responsible does the work, Accountable answers for the result, Consulted give input, and Informed are kept up to date. Press the ? on a row for more.";
export type ArciRun = { text: string } | { letter: ArciLetter };

// A letter stands on its own (after the start, a space or an opening bracket) and comes right
// before an @mention. Elsewhere "[A]" is more likely an option or a list marker ("[A] ship now
// [B] wait"), so it stays text.
const TOKEN = /(?<=^|[\s(])\[([ARCI])\](?=\s*@[\p{L}\p{N}_])/gu;

export function splitArci(text: string): ArciRun[] {
  const runs: ArciRun[] = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    if (m.index > at) runs.push({ text: text.slice(at, m.index) });
    runs.push({ letter: m[1] as ArciLetter });
    at = m.index + m[0].length;
  }
  if (at < text.length || runs.length === 0) runs.push({ text: text.slice(at) });
  return runs;
}
