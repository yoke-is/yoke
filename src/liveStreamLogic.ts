import type { SecretLinkVisibility, SecretShareLink } from "./components/secretShare";

/** A live stream as the Mac reports it (`StreamView` in src-tauri/src/streams.rs). */
export type StreamView = {
  id: string;
  project: string;
  /** The link to copy; none while the stream stops. */
  url: string | null;
  visibility: SecretLinkVisibility;
  /** The server hasn't confirmed the last change of who can watch, so it may not be `visibility`. */
  visibility_unconfirmed: boolean;
  hide: boolean;
  /** Paused: its viewers get nothing new until it is set live again. */
  state: "live" | "paused" | "stopping";
  /** Paused by something newer than this Mac's last Stop, so Resume alone doesn't set it live. */
  held?: boolean;
  /** When the server ends it by itself, in ms since the epoch. */
  ends_at: number | null;
  /** How many watch it, as the server last said; null until it has. */
  viewers: number | null;
  /** It is on a server this Yoke doesn't use, which is asked nothing: stopping only forgets it here. */
  other_server?: boolean;
};

/** What the window says once such a stream is forgotten: its server was never asked to stop it. */
export const FORGOTTEN = "Live stream forgotten on this Mac. Its server wasn't asked, so its link may work until the stream ends by itself.";

/** A project's stream the server ended by itself (`Ended` in src-tauri/src/streams.rs). */
export type StreamEnded = {
  project: string;
  /** It ran to the end the server gave it, 7 days after it started; false when ended sooner. */
  reached_end: boolean;
};

/** What the top bar says of a stream the server ended by itself, with why when it knows. */
export function endedText(ended: StreamEnded): { label: string; reason: string | null } {
  return { label: "The live stream ended", reason: ended.reached_end ? "It ran for its 7 days." : null };
}

/** What the project's top bar says about its streams: nothing when there is none. A stream whose
 *  stop the server hasn't confirmed still reads as stopping, never as ended, and a paused one
 *  never as live. */
export type LiveStatus =
  | { kind: "none" }
  | { kind: "live"; label: string; stop: string; stopping: number }
  | { kind: "stopping"; label: string };

export function liveStatus(streams: readonly StreamView[]): LiveStatus {
  const live = streams.filter((s) => s.state === "live");
  const paused = streams.filter((s) => s.state === "paused").length;
  const running = live.length + paused;
  const elsewhere = streams.filter((s) => s.state !== "stopping" && s.other_server).length;
  const stopping = streams.length - running;
  if (running === 1 && elsewhere) return { kind: "live", label: "Live stream on a server Yoke doesn't use", stop: "Forget", stopping };
  if (running > 1) {
    const label = paused === running ? `${running} live streams paused` : `Live · ${running} streams${paused ? `, ${paused} paused` : ""}`;
    return { kind: "live", label, stop: "Stop all", stopping };
  }
  if (paused) return { kind: "live", label: "Live stream paused", stop: "Stop", stopping };
  if (running) {
    const viewers = live[0].viewers;
    return { kind: "live", label: viewers === null ? "Live" : `Live · ${viewers} watching`, stop: "Stop", stopping };
  }
  if (stopping) return { kind: "stopping", label: "Stopping…" };
  return { kind: "none" };
}

/** When a stream ends by itself, as the dialog says it: "Ends December 27 at 3:00 PM". */
export function streamEnds(at: number): string {
  const when = new Date(at);
  const day = when.toLocaleDateString("en-US", { month: "long", day: "numeric" });
  const time = when.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return `Ends ${day} at ${time}`;
}

/** The stream the dialog opens with: the newest that runs, live or paused. */
export function openingStream(streams: readonly StreamView[]): StreamView | undefined {
  return streams.filter((s) => s.state !== "stopping" && s.url).at(-1);
}

/** A stream as the secret-link dialog shows a link. */
export function streamLink(stream: StreamView): SecretShareLink {
  return stream.url
    ? { url: stream.visibility_unconfirmed ? "" : stream.url, visibility: stream.visibility, hide: stream.hide, ...(stream.ends_at !== null && { ends_at: stream.ends_at }), ...(stream.state === "paused" && { paused: stream.held ? "held" as const : true }), ...(stream.other_server && { other_server: true }), ...(stream.visibility_unconfirmed && { pending: "visibility" as const }) }
    : { url: "", visibility: stream.visibility, hide: stream.hide, pending: "revoke" };
}
