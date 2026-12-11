// Stand-ins for the two Sparkle types sendMode.ts imports. Yoke has no terminal focus owner and
// drives the mic itself, so these are the minimal shapes sendMode needs.
export type FocusOwner = "terminal" | "other";
export type MicIntent = "off" | "active";
