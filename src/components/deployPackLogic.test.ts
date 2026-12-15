import { expect, it } from "vitest";
import { packLine } from "./deployPackLogic";

const date = (ms: number) => `day ${ms}`;
it("shows the price before the first deploy", () => {
  expect(packLine({ state: "none", paid_until: null, price_credits: 5 }, false, date)).toEqual({ text: "Costs 5 credits for each 30 days it's up.", paused: false });
  expect(packLine({ state: "down", paid_until: 9, price_credits: 1 }, false, date).text).toBe("Costs 1 credit for each 30 days it's up.");
});
it("says until when a live preview is paid for", () => {
  // The relay's answer decides, even when this Mac's log has no deploy (another Mac deployed it).
  for (const live of [true, false]) expect(packLine({ state: "live", paid_until: 42, price_credits: 5 }, live, date).text).toBe("Paid through day 42, then 5 credits for each 30 days.");
  for (const paid_until of [0, null]) expect(packLine({ state: "live", paid_until, price_credits: 5 }, true, date).text).toBe("Costs 5 credits for each 30 days it's up.");
});
it("says why a preview is paused, whatever this Mac's log says", () => {
  for (const live of [true, false]) expect(packLine({ state: "paused", paid_until: 1, price_credits: 5 }, live, date)).toEqual({ text: "Paused: there weren't enough Yoke credits for its next 30 days, so its address shows a paused page. Deploy again once you have enough.", paused: true });
});
it("names no price it couldn't read from the relay", () => {
  for (const pack of [null, undefined]) for (const live of [true, false]) {
    expect(packLine(pack, live, date).text).toContain("Yoke credits");
    expect(packLine(pack, live, date).text).not.toMatch(/\d+ credits?\b/);
  }
});
