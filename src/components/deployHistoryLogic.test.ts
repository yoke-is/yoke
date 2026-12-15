import { expect, it } from "vitest";
import { historyLine } from "./deployHistoryLogic";

const now = Date.UTC(2026, 11, 15, 12, 0, 0);
const at = (minutesAgo: number) => (now - minutesAgo * 60_000) / 1000;

it("says what happened, at which commit, who did it, when, and where", () => {
  expect(historyLine({ at: at(5), project: "p", action: "deploy", ok: true, url: "https://ydp-1.yoke-is.workers.dev", by: "Ada Lovelace", commit: "3f2a9c4" }, now))
    .toBe("Deployed 3f2a9c4 · Ada Lovelace · 5 min ago · ydp-1.yoke-is.workers.dev");
});

it("leaves out what wasn't known, and names a rollback and a takedown for what they did", () => {
  expect(historyLine({ at: at(0), project: "p", action: "deploy", ok: true, url: "https://ydp-1.yoke-is.workers.dev" }, now))
    .toBe("Deployed · just now · ydp-1.yoke-is.workers.dev");
  expect(historyLine({ at: at(120), project: "p", action: "roll_back", ok: true, url: "https://ydp-1.yoke-is.workers.dev", by: "Ada" }, now))
    .toBe("Rolled back to the upload before · Ada · 2 h ago · ydp-1.yoke-is.workers.dev");
  expect(historyLine({ at: at(3 * 1440), project: "p", action: "take_down", ok: true }, now))
    .toBe("Taken down · 3 d ago");
});
