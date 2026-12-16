// ARCI letters in chat: [A], [R], [C] or [I] before an @mention says why someone is addressed
// about a task. Each shows as a coloured letter square.

export const ARCI = { A: "Accountable", R: "Responsible", C: "Consulted", I: "Informed" } as const;
export type ArciLetter = keyof typeof ARCI;
export type ArciRun = { text: string } | { letter: ArciLetter };

// A letter stands on its own: after the start, a space or an opening bracket, and before the end,
// a space or punctuation. "[A](…)" is a Markdown link, so a "(" right after doesn't count.
const TOKEN = /(?<=^|[\s(])\[([ARCI])\](?=$|[\s.,;:!?)])/g;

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
