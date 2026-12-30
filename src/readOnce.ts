/** Per event, what a reading of its words found, by the words read: its own, or those the chat draws
 *  in their place. A thread that changes keeps the event objects it had (`takePolled` in thread.ts),
 *  so each one's words are read once however long the thread grows, and a new message costs a reading
 *  of that message alone. Only the texts read last are kept: a page's card reads differently after
 *  each build of it is published. */
const KEPT = 6;
const readings = new WeakMap<object, { text: string; found: Map<string, unknown> }[]>();

/** `read(text)`, kept with `e` under the name `what`, which says everything else it depends on. */
export function readOnce<T>(e: object, text: string, what: string, read: (text: string) => T): T {
  let all = readings.get(e);
  if (!all) readings.set(e, (all = []));
  const at = all.findIndex((r) => r.text === text);
  const of = at < 0 ? { text, found: new Map<string, unknown>() } : all[at];
  if (at !== all.length - 1 || at < 0) {
    if (at >= 0) all.splice(at, 1);
    all.push(of);
    if (all.length > KEPT) all.shift();
  }
  if (!of.found.has(what)) of.found.set(what, read(text));
  return of.found.get(what) as T;
}
