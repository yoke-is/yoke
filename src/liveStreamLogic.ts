import type { SecretLinkVisibility, SecretShareLink } from "./components/secretShare";

/** A live stream as the Mac reports it (`StreamView` in src-tauri/src/streams.rs). */
export type StreamView = {
  id: string;
  project: string;
  /** The link to copy; none while the stream stops. */
  url: string | null;
  visibility: SecretLinkVisibility;
  hide: boolean;
  state: "live" | "stopping";
};

/** What the project's top bar says about its streams: nothing when there is none. A stream whose
 *  stop the relay hasn't confirmed still reads as stopping, never as ended. */
export type LiveStatus =
  | { kind: "none" }
  | { kind: "live"; label: string; stop: string; stopping: number }
  | { kind: "stopping"; label: string };

export function liveStatus(streams: readonly StreamView[]): LiveStatus {
  const live = streams.filter((s) => s.state === "live").length;
  const stopping = streams.length - live;
  if (live) return { kind: "live", label: live > 1 ? `Live · ${live} streams` : "Live", stop: live > 1 ? "Stop all" : "Stop", stopping };
  if (stopping) return { kind: "stopping", label: "Stopping…" };
  return { kind: "none" };
}

/** The stream the dialog opens with: the newest live one. */
export function openingStream(streams: readonly StreamView[]): StreamView | undefined {
  return streams.filter((s) => s.state === "live" && s.url).at(-1);
}

/** A stream as the secret-link dialog shows a link. */
export function streamLink(stream: StreamView): SecretShareLink {
  return stream.url
    ? { url: stream.url, visibility: stream.visibility, hide: stream.hide }
    : { url: "", visibility: stream.visibility, hide: stream.hide, pending: "revoke" };
}
