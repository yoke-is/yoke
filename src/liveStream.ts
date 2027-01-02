import { call, showNotice } from "./app";
import { onResume } from "./stopSignal";
import { button, h } from "./dom";
import { KnownLink, openSecretShare } from "./components/secretShare";
import { endedText, FORGOTTEN, liveStatus, openingStream, streamLink, type StreamEnded, type StreamView } from "./liveStreamLogic";
import "./liveStream.css";

/** Told whenever this window changes a project's streams, so its status shows the change at once. */
const CHANGED = "yoke:live-streams";
/** How often the status reads the Mac's file again while a stop is unconfirmed. */
export const POLL_MS = 5000;
/** How often the status reads again while a stream runs, for how many watch it: as often as the Mac
 *  asks its server (at most every 30 s). The next read is timed from when the last one returned,
 *  and a timer never fires early, so each one finds the server's count due. */
export const VIEWERS_MS = 30_000;
const changed = (project: string) => window.dispatchEvent(new CustomEvent(CHANGED, { detail: project }));

/** Opens the secret-link dialog for a live stream of the whole project: who can watch, Hide
 *  sensitive data (always on for anyone with the link), the link to copy, and Stop. */
export async function openLiveStream(project: string, title: string): Promise<HTMLDialogElement | null> {
  let streams: StreamView[];
  let membersApart = false;
  try {
    [streams, membersApart] = await Promise.all([
      call<StreamView[]>("stream_state", { id: project }),
      // Only the wording depends on it.
      call<boolean>("item_share_members_apart", { id: project }).catch(() => false),
    ]);
  } catch {
    showNotice("Couldn't read this project's live streams. Try again.");
    return null;
  }
  let current = openingStream(streams);
  const mine = () => {
    if (!current) throw new Error("No live stream.");
    return current.id;
  };
  /** After a change that failed, the stream as this Mac knows it now: a refused change leaves who
   *  can watch known, where only a lost answer leaves it unconfirmed. One the Mac no longer has, as
   *  when the server ended it, has no link. */
  const known = async (error: unknown): Promise<never> => {
    const id = current?.id;
    const now = await call<StreamView[]>("stream_state", { id: project }).catch(() => null);
    const found = now?.find((s) => s.id === id);
    if (!now) throw error;
    current = found;
    throw new KnownLink(error, found && streamLink(found));
  };
  const dialog = openSecretShare({ title, stream: true, membersApart, link: current && streamLink(current) }, {
    async createLink(visibility, hide, signal) {
      signal.throwIfAborted();
      current = await call<StreamView>("stream_create", { id: project, visibility, hide }).finally(() => changed(project));
      return streamLink(current);
    },
    async setVisibility(_link, visibility, _hide, signal) {
      signal.throwIfAborted();
      current = await call<StreamView>("stream_set_visibility", { id: project, stream: mine(), visibility })
        .catch(known).finally(() => changed(project));
      return streamLink(current);
    },
    async setLive(_link, signal) {
      signal.throwIfAborted();
      current = await call<StreamView>("stream_set_live", { id: project, stream: mine() })
        .catch(known).finally(() => changed(project));
      return streamLink(current);
    },
    async revokeLink() {
      const left = await call<StreamView | null>("stream_stop", { id: project, stream: mine() }).finally(() => changed(project));
      // The relay hasn't confirmed: the dialog says it is still stopping, and the Mac keeps trying.
      if (left) throw new Error("The live stream is still stopping.");
      current = undefined;
    },
  });
  // A paused stream's dialog would keep saying so after Resume: the Mac shows it paused until it asks
  // the server to resume it. It closes instead, as every share dialog does on Stop; reopened, it reads again.
  const unsubscribe = onResume(() => {
    if (current?.state === "paused") dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
  });
  dialog.addEventListener("close", unsubscribe, { once: true });
  return dialog;
}

/** The project's streaming state for its top bar: "Live" with how many watch and Stop, "Live
 *  stream paused" while its server holds it paused, "Stopping…" until the server confirms, or "The
 *  live stream ended" with Dismiss once the server ended one by itself. Empty otherwise. Reads only
 *  what the Mac keeps. Whoever shows it calls `dispose` when it goes. */
export function liveStreamStatus(project: string): { element: HTMLElement; dispose: () => void } {
  const element = h("div", { class: "live-stream-status", role: "status", "aria-live": "polite" });
  let streams: StreamView[] = [];
  let ended: StreamEnded | null = null;
  let stopping = false;
  const render = () => {
    const status = liveStatus(streams);
    element.replaceChildren();
    element.hidden = status.kind === "none" && !ended;
    if (status.kind === "none") {
      if (!ended) return;
      const { label, reason } = endedText(ended);
      element.append(
        h("span", { class: "live-stream-ended" }, label),
        ...(reason ? [h("span", { class: "live-stream-ended-reason" }, reason)] : []),
        button("Dismiss", () => void dismiss(), "btn live-stream-dismiss"),
      );
      return;
    }
    if (status.kind === "stopping" || stopping) {
      element.append(h("span", { class: "live-stream-stopping" }, "Stopping…"));
      return;
    }
    element.append(
      h("span", { class: "live-stream-badge" }, h("span", { class: "live-stream-dot", "aria-hidden": "true" }), status.label),
      button(status.stop, () => void stop(), "btn danger live-stream-stop"),
    );
  };
  const listening = new AbortController();
  let polling: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  const read = async () => {
    if (listening.signal.aborted) return;
    // A read that fails keeps what was shown: an unconfirmed stop never looks finished.
    let failed = false;
    try {
      // In turn: reading the streams is what finds one the server ended, and notes it.
      const read = await call<StreamView[]>("stream_state", { id: project });
      ended = await call<StreamEnded | null>("stream_ended", { id: project });
      streams = read;
      failures = 0;
    } catch { failed = true; failures++; }
    if (listening.signal.aborted) return;
    render();
    // The Mac keeps trying a stop the relay hasn't confirmed; its file says when one is confirmed.
    // A read that failed is tried again too, so a first one that fails still learns of a stop.
    clearTimeout(polling);
    // Failing reads are tried less often each time, up to once a minute.
    const wait = failed ? Math.min(POLL_MS * 2 ** (failures - 1), 60_000) : POLL_MS;
    if (failed || streams.some((s) => s.state === "stopping")) polling = setTimeout(() => void read(), wait);
    // While one runs, how many watch is read again; the Mac asks its server at most every 30 s.
    else if (streams.length) polling = setTimeout(() => void read(), VIEWERS_MS);
  };
  const stop = async () => {
    stopping = true;
    render();
    let forgot = false;
    try {
      for (const s of streams.filter((s) => s.state !== "stopping")) {
        await call<StreamView | null>("stream_stop", { id: project, stream: s.id });
        forgot ||= !!s.other_server;
      }
      if (forgot) showNotice(FORGOTTEN);
    } catch {
      showNotice(`${forgot ? `${FORGOTTEN} ` : ""}Couldn't stop the live stream. Try again.`);
    } finally {
      stopping = false;
      changed(project);
    }
  };
  const dismiss = async () => {
    try {
      await call<null>("stream_dismiss_ended", { id: project });
      ended = null;
      render();
    } catch {
      showNotice("Couldn't dismiss that. Try again.");
    }
  };
  window.addEventListener(CHANGED, (event) => {
    if ((event as CustomEvent<string>).detail === project) void read();
  }, { signal: listening.signal });
  render();
  void read();
  return { element, dispose: () => { listening.abort(); clearTimeout(polling); } };
}
