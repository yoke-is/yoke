import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { calendarFile, meetingWhen, meetingsIn } from "./meetingLogic";

const meet = (rest: string) => meetingsIn(`See you then.\n\n<!-- yoke:meet ${rest} -->`);
const start = (time: string, zone: string) => {
  const [m] = meet(`start=${time} zone=${zone} minutes=30 Talk again`);
  return m && new Date(m.start).toISOString();
};

describe("a time an agent suggests", () => {
  it("is the moment that clock shows in that zone, on either side of a clock change", () => {
    expect(start("2026-12-30T15:00", "America/Los_Angeles")).toBe("2026-12-30T23:00:00.000Z");
    expect(start("2026-07-01T15:00", "America/Los_Angeles")).toBe("2026-07-01T22:00:00.000Z");
    // The clocks go forward at 2 AM on March 14, 2027.
    expect(start("2027-03-14T01:30", "America/Los_Angeles")).toBe("2027-03-14T09:30:00.000Z");
    expect(start("2027-03-14T03:00", "America/Los_Angeles")).toBe("2027-03-14T10:00:00.000Z");
    // And back on November 7: 1:30 comes twice, and the first is meant.
    expect(start("2027-11-07T01:30", "America/Los_Angeles")).toBe("2027-11-07T08:30:00.000Z");
    expect(start("2026-12-30T00:15", "Asia/Kolkata")).toBe("2026-12-29T18:45:00.000Z");
    expect(start("2026-12-30T15:00", "America/Argentina/Buenos_Aires")).toBe("2026-12-30T18:00:00.000Z");
    expect(start("2026-12-30T15:00", "UTC")).toBe("2026-12-30T15:00:00.000Z");
  });

  it("isn't guessed when it can't be read or doesn't exist", () => {
    for (const bad of [
      "start=2027-02-30T15:00 zone=America/Los_Angeles minutes=30 Talk",
      "start=2027-03-14T02:30 zone=America/Los_Angeles minutes=30 Talk",
      "start=2026-12-30T25:00 zone=America/Los_Angeles minutes=30 Talk",
      "start=2026-12-30T15:00 zone=Mars/Olympus minutes=30 Talk",
      "start=2027-07-01T15:00 zone=EST minutes=30 Talk",
      "start=2026-12-30T15:00 zone=Etc/GMT+5 minutes=30 Talk",
      "start=2026-12-30T15:00 zone=etc/gmt+5 minutes=30 Talk",
      "start=2026-12-30T15:00 minutes=30 Talk",
      "start=2026-12-30T15:00 zone=UTC minutes=0 Talk",
      "start=2026-12-30T15:00 zone=UTC minutes=30",
      "tomorrow at three",
    ]) expect(meet(bad), bad).toEqual([null]);
  });

  it("is only a marker line outside code, and there can be several", () => {
    const line = "<!-- yoke:meet start=2026-12-30T15:00 zone=UTC minutes=30 Talk -->";
    expect(meetingsIn("Let's talk tomorrow at three")).toEqual([]);
    expect(meetingsIn(line.replace("Talk", "Review the `yoked` plan"))[0]?.title).toBe("Review the yoked plan");
    expect(meetingsIn(`Write \`${line}\` or\n\`\`\`\n${line}\n\`\`\``)).toEqual([]);
    expect(meetingsIn(`${line}\n${line.replace("30T", "31T")}`).map((m) => m && new Date(m.start).getUTCDate())).toEqual([30, 31]);
  });

  it("reads in the time zone of whoever sees it, with the year when it isn't this one", () => {
    const [m] = meet("start=2026-12-30T15:00 zone=America/Los_Angeles minutes=30 Talk again");
    const now = Date.UTC(2026, 11, 29);
    expect(meetingWhen(m!, now, "America/Los_Angeles", "en-US")).toBe("Wed, Dec 30, 3:00 – 3:30 PM PST");
    expect(meetingWhen(m!, now, "America/New_York", "en-US")).toBe("Wed, Dec 30, 6:00 – 6:30 PM EST");
    expect(meetingWhen(m!, Date.UTC(2025, 11, 29), "America/New_York", "en-US")).toContain("2026");
  });
});

it("makes a calendar file of the event, its long lines folded", () => {
  const at = Date.UTC(2026, 11, 29, 6);
  const event = { title: "Talk again, about the book", start: Date.UTC(2026, 11, 30, 23), minutes: 30 };
  // `EVENT` in src-tauri/src/calendar.rs holds the same text.
  expect(calendarFile(event, "m1", at)).toBe("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Yoke//Calendar helper//EN\r\nBEGIN:VEVENT\r\nUID:m1-1798671600000@yoke.is\r\nDTSTAMP:20261229T060000Z\r\nDTSTART:20261230T230000Z\r\nDTEND:20261230T233000Z\r\nSUMMARY:Talk again\\, about the book\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
  const title = "é".repeat(100);
  const lines = calendarFile({ ...event, title }, "m1", at).split("\r\n");
  expect(Math.max(...lines.map((l) => new TextEncoder().encode(l).length))).toBeLessThanOrEqual(75);
  expect(lines.join("\r\n").replace(/\r\n /g, "")).toContain(`SUMMARY:${title}\r\n`);
});

it("reads the example agents are given", () => {
  const lines = readFileSync("src-tauri/preamble/meeting-time.md", "utf8").split("\n").filter((l) => l.includes("yoke:meet"));
  expect(meetingsIn(lines.join("\n"))).toEqual([{ title: "Talk again", start: Date.UTC(2026, 0, 30, 20), minutes: 30 }]);
});
