import { call, showNotice } from "./app";
import { button, h } from "./dom";
import { openSecretShare } from "./components/secretShare";
import { liveStatus, openingStream, streamLink, type StreamView } from "./liveStreamLogic";
import "./liveStream.css";

/** Told whenever this window changes a project's streams, so its status shows the change at once. */
const CHANGED = "yoke:live-streams";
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
  return openSecretShare({ title, stream: true, membersApart, link: current && streamLink(current) }, {
    async createLink(visibility, hide, signal) {
      signal.throwIfAborted();
      current = await call<StreamView>("stream_create", { id: project, visibility, hide }).finally(() => changed(project));
      return streamLink(current);
    },
    async setVisibility(_link, visibility, _hide, signal) {
      signal.throwIfAborted();
      current = await call<StreamView>("stream_set_visibility", { id: project, stream: mine(), visibility })
        .finally(() => changed(project));
      return streamLink(current);
    },
    async revokeLink() {
      const left = await call<StreamView | null>("stream_stop", { id: project, stream: mine() }).finally(() => changed(project));
      // The relay hasn't confirmed: the dialog says it is still stopping, and the Mac keeps trying.
      if (left) throw new Error("The live stream is still stopping.");
      current = undefined;
    },
  });
}

/** The project's streaming state for its top bar: "Live" with Stop, or "Stopping…" until the
 *  relay confirms. Empty while the project isn't streaming. Reads only what the Mac keeps. */
export function liveStreamStatus(project: string): HTMLElement {
  const element = h("div", { class: "live-stream-status", role: "status", "aria-live": "polite" });
  let streams: StreamView[] = [];
  let stopping = false;
  const render = () => {
    const status = liveStatus(streams);
    element.replaceChildren();
    element.hidden = status.kind === "none";
    if (status.kind === "none") return;
    if (status.kind === "stopping" || stopping) {
      element.append(h("span", { class: "live-stream-stopping" }, "Stopping…"));
      return;
    }
    element.append(
      h("span", { class: "live-stream-badge" }, h("span", { class: "live-stream-dot", "aria-hidden": "true" }), status.label),
      button(status.stop, () => void stop(), "btn live-stream-stop"),
    );
  };
  const read = async () => {
    try { streams = await call<StreamView[]>("stream_state", { id: project }); }
    catch { streams = []; }
    render();
  };
  const stop = async () => {
    stopping = true;
    render();
    try {
      for (const s of streams.filter((s) => s.state === "live")) {
        await call<StreamView | null>("stream_stop", { id: project, stream: s.id });
      }
    } catch {
      showNotice("Couldn't stop the live stream. Try again.");
    } finally {
      stopping = false;
      changed(project);
    }
  };
  window.addEventListener(CHANGED, (event) => {
    if ((event as CustomEvent<string>).detail === project && element.isConnected) void read();
  });
  render();
  void read();
  return element;
}
