// Follow the app core's link state: its events, and one read for where it stood first.

import type { Link } from "./shellLogic";

export interface LinkDeps {
  /** Subscribe to the core's `link` events; resolves once subscribed. */
  listen: (on: (l: Link) => void) => Promise<unknown>;
  /** The core's current state, or null before it has one. */
  read: () => Promise<Link | null>;
  apply: (l: Link) => void;
}

/** Subscribe first, then read: a read that lands after an event is older than it and is dropped. */
export async function followLink(d: LinkDeps): Promise<void> {
  let heard = false;
  try {
    await d.listen((l) => {
      heard = true;
      d.apply(l);
    });
  } finally {
    // Without events, the one read is still better than showing nothing.
    const now = await d.read();
    if (now && !heard) d.apply(now);
  }
}
