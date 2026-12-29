/** A time people settled on to talk again, as an agent proposes it in a marker line of its reply:
 *  `<!-- yoke:meet start=2026-12-30T15:00 zone=America/Los_Angeles minutes=30 Talk again -->`.
 *  The agent gives the clock time people said and whose time zone they meant; the exact moment is
 *  worked out here, so no agent does the daylight-saving arithmetic. */
import { markerLines } from "./thread";

export interface Meeting {
  title: string;
  /** Milliseconds since 1970. */
  start: number;
  minutes: number;
}

const MARKER = /^<!--\s*yoke:meet\s+start=(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)\s+zone=(UTC|(?![Ee][Tt][Cc]\/)[A-Za-z_]+\/[\w+/-]+)\s+minutes=(\d{1,4})\s+(\S.*?)\s*-->$/;

/** Each time `text` proposes; null for one that can't be read or doesn't exist (February 30, an
 *  hour the clocks skip, a zone that isn't a region and city or UTC: `EST` stays five hours behind
 *  in summer, when people who say it mean four, and `Etc/GMT+5` is behind, not ahead), so a wrong time is never shown as if it were right. */
export function meetingsIn(text: string): (Meeting | null)[] {
  if (!text.includes("yoke:meet")) return [];
  // `markerLines` puts "code" for a title's words in backticks, so they go first.
  const plain = text.replace(/^\s*<!--\s*yoke:meet\b.*$/gm, (line) => line.replace(/`/g, ""));
  return markerLines(plain).filter((line) => /^<!--\s*yoke:meet\b/.test(line)).map((line) => {
    const m = MARKER.exec(line);
    const minutes = Number(m?.[7]);
    if (!m || minutes < 1 || minutes > 1440) return null;
    const [y, mo, d, h, mi] = m.slice(1, 6).map(Number);
    const start = momentIn(Date.UTC(y, mo - 1, d, h, mi), m.slice(1, 6).join(" "), m[6]);
    return start === null ? null : { title: m[8], start, minutes };
  });
}

/** When clocks in `zone` show `said` ("2026 12 30 15 00"), which is the time `wall` in UTC. */
function momentIn(wall: number, said: string, zone: string): number | null {
  let clock: Intl.DateTimeFormat;
  try {
    clock = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  } catch {
    return null;
  }
  const shows = (at: number) => {
    const part = Object.fromEntries(clock.formatToParts(at).map((p) => [p.type, p.value]));
    return [part.year, part.month, part.day, part.hour, part.minute];
  };
  const offset = (at: number) => {
    const [y, mo, d, h, mi] = shows(at).map(Number);
    return Date.UTC(y, mo - 1, d, h, mi) - at;
  };
  // The offset a day before and a day after are the only two it can have. In an hour the clocks
  // show twice, the first is meant.
  const day = 86_400_000;
  return [wall - offset(wall - day), wall - offset(wall + day)].sort((a, b) => a - b).find((at) => shows(at).join(" ") === said) ?? null;
}

/** The time as the person reading it has it: "Wed, Dec 30, 3:00 – 3:30 PM PST". `zone` and
 *  `locale` are theirs unless given. */
export function meetingWhen(m: Meeting, now: number, zone?: string, locale?: string): string {
  const year = (at: number) => new Date(at).toLocaleDateString("en-US", { year: "numeric", timeZone: zone });
  return new Intl.DateTimeFormat(locale, {
    weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", timeZone: zone,
    ...(year(m.start) === year(now) ? {} : { year: "numeric" }),
  }).formatRange(m.start, m.start + m.minutes * 60_000).replace(/[\u2009\u202f]/g, " ");
}

/** A line of a calendar file: at most 75 bytes, going on after a line break and a space. */
function folded(line: string): string {
  const out: string[] = [];
  let part = "", bytes = 0;
  for (const c of line) {
    const size = new TextEncoder().encode(c).length;
    if (bytes + size > 75) {
      out.push(part);
      part = " ";
      bytes = 1;
    }
    part += c;
    bytes += size;
  }
  return [...out, part].join("\r\n");
}

/** `m` as a calendar file (RFC 5545). `message` is the id of the message that proposed it: everyone
 *  who adds it gets the same event id, so adding it twice doesn't make two. */
export function calendarFile(m: Meeting, message: string, at: number): string {
  const utc = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Yoke//Calendar helper//EN",
    "BEGIN:VEVENT",
    `UID:${message}-${m.start}@yoke.is`,
    `DTSTAMP:${utc(at)}`,
    `DTSTART:${utc(m.start)}`,
    `DTEND:${utc(m.start + m.minutes * 60_000)}`,
    `SUMMARY:${m.title.replace(/[\\;,]/g, "\\$&")}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].map(folded).join("\r\n");
}
