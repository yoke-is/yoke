/** Which Concierge leads a project's fleet: the project's own and those of the person's other Macs. */

/** The project whose Concierge leads `here`'s fleet: the saved pick while it is still one of the
 *  Macs, else `here` itself. */
export function leadOf(here: string, macs: string[], picked: string | undefined): string {
  return picked && macs.includes(picked) ? picked : here;
}

/** The badge on the Concierge row of project `row` in `here`'s Agents panel: the lead's says Lead,
 *  each other Mac's Concierge leads its own Mac. None without another Mac, or for a row outside
 *  the fleet. */
export function leadBadge(here: string, row: string, macs: string[], picked: string | undefined): "Lead" | "Mac lead" | null {
  if (!macs.length || (row !== here && !macs.includes(row))) return null;
  return row === leadOf(here, macs, picked) ? "Lead" : "Mac lead";
}
