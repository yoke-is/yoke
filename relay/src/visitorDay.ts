/** What the hosting dispatcher makes one page's visitor ids with, for one Pacific day. */
export type VisitorDay = { day: string; secret: string };

const PACIFIC = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" });
export const pacificDay = (at: number) => PACIFIC.format(at);

/** The first moment of the next Pacific day. A day is 23 to 25 hours long. */
export function pacificDayEnd(at: number): number {
  const today = pacificDay(at);
  let last = at, next = at + 25 * 60 * 60 * 1000;
  while (next - last > 1) {
    const middle = Math.floor((last + next) / 2);
    if (pacificDay(middle) === today) last = middle; else next = middle;
  }
  return next;
}
