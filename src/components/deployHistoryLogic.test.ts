import { expect, it } from "vitest";
import { historyLine, historyLines, undoesRollBack, type DeployEntry } from "./deployHistoryLogic";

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

it("says a second rollback went back to the newer upload, and offers Undo only while on the older one", () => {
  const e = (action: DeployEntry["action"], m: number): DeployEntry => ({ at: at(m), project: "p", action, ok: true });
  const deployed = [e("deploy", 30), e("deploy", 40)];
  const once = [e("roll_back", 20), ...deployed];
  const twice = [e("roll_back", 10), ...once];
  const thrice = [e("roll_back", 5), ...twice];
  expect(historyLines(twice, now).slice(0, 2)).toEqual(["Back to the newer upload · 10 min ago", "Rolled back to the upload before · 20 min ago"]);
  expect(historyLines(thrice, now)[0]).toBe("Rolled back to the upload before · 5 min ago");
  expect([deployed, once, twice, thrice].map(undoesRollBack)).toEqual([false, true, false, true]);
});

it("spells who did it as they do", () => {
  expect(historyLine({ at: at(5), project: "p", action: "deploy", ok: true, by: "drodio" }, now)).toBe("Deployed · DROdio · 5 min ago");
});
