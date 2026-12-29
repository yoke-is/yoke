// How a support ticket's state and times read, in its panel and in the list.

/** The ticket's state, in words. */
export function statusWords(status: string): string {
  if (status === "awaiting_user") return "Support answered";
  if (status === "resolved") return "Resolved";
  return "Waiting for support";
}

export function ticketTime(at: string): string {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
