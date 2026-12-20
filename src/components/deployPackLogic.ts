/** What the relay bills for a preview (`site_deploy::Pack`). */
export interface Pack { state: "none" | "live" | "paused" | "down"; paid_until: number | null; price_credits: number }

const day = (ms: number) => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** The Preview section's line about the Deploy pack: the price before a deploy, when the paid days
 * end while it's live, and why it's paused. The relay's answer decides; `pack` is null when it
 * couldn't say, so the line names no number it can't vouch for, and `live` (this Mac's log) only
 * picks that line's wording. */
export function packLine(pack: Pack | null | undefined, live: boolean, date: (ms: number) => string = day): { text: string; paused: boolean } {
  if (pack?.state === "paused") return { text: "Paused: there weren't enough Yoke credits for its next 30 days, so its address shows a paused page. Deploy again once you have enough.", paused: true };
  if (!pack) return { text: live ? "Live previews cost Yoke credits for each 30 days they're up." : "A live preview costs Yoke credits for each 30 days it's up.", paused: false };
  const price = `${pack.price_credits} ${pack.price_credits === 1 ? "credit" : "credits"}`;
  if (pack.state === "live" && pack.paid_until && pack.paid_until > 0) return { text: `Paid through ${date(pack.paid_until)}, then ${price} for each 30 days.`, paused: false };
  return { text: `Costs ${price} for each 30 days it's up.`, paused: false };
}
