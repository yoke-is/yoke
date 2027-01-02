import { describe, expect, it } from "vitest";
import { liveStatus, openingStream, streamEnds, streamLink, type StreamView } from "./liveStreamLogic";

const stream = (id: string, state: StreamView["state"] = "live", viewers: number | null = null): StreamView => ({
  id, project: "p", url: state !== "stopping" ? `https://app.yoke.is/live/r/${id}#t=token` : null,
  visibility: "anyone", visibility_unconfirmed: false, hide: true, state, ends_at: null, viewers,
});

describe("liveStatus", () => {
  it("says how many watch once the server has said, and that a stream is paused, never live", () => {
    expect(liveStatus([stream("a", "live", 0)])).toEqual({ kind: "live", label: "Live · 0 watching", stop: "Stop", stopping: 0 });
    expect(liveStatus([stream("a", "live", 3)])).toEqual({ kind: "live", label: "Live · 3 watching", stop: "Stop", stopping: 0 });
    expect(liveStatus([stream("a", "paused", 3)])).toEqual({ kind: "live", label: "Live stream paused", stop: "Stop", stopping: 0 });
    expect(liveStatus([stream("a", "paused"), stream("b", "paused")])).toEqual({ kind: "live", label: "2 live streams paused", stop: "Stop all", stopping: 0 });
    expect(liveStatus([stream("a"), stream("b", "paused")])).toEqual({ kind: "live", label: "Live · 2 streams, 1 paused", stop: "Stop all", stopping: 0 });
  });

  it("says a stream is on a server Yoke doesn't use, whatever that server last said, and offers Forget", () => {
    for (const state of ["live", "paused"] as const) {
      expect(liveStatus([{ ...stream("a", state, 3), other_server: true }]))
        .toEqual({ kind: "live", label: "Live stream on a server Yoke doesn't use", stop: "Forget", stopping: 0 });
    }
  });

  it("says when a stream ends by itself", () => {
    expect(streamEnds(new Date(2026, 11, 27, 15, 4).getTime())).toBe("Ends December 27 at 3:04 PM");
  });


  it("says nothing for a project that isn't streaming", () => {
    expect(liveStatus([])).toEqual({ kind: "none" });
  });

  it("says Live with Stop, and counts more than one", () => {
    expect(liveStatus([stream("a")])).toEqual({ kind: "live", label: "Live", stop: "Stop", stopping: 0 });
    expect(liveStatus([stream("a"), stream("b"), stream("c", "stopping")]))
      .toEqual({ kind: "live", label: "Live · 2 streams", stop: "Stop all", stopping: 1 });
  });

  it("says Stopping… until the relay confirms, never that it ended", () => {
    expect(liveStatus([stream("a", "stopping")])).toEqual({ kind: "stopping", label: "Stopping…" });
  });
});

describe("the dialog's stream", () => {
  it("opens with the newest live stream, never one that is stopping", () => {
    expect(openingStream([stream("a"), stream("b"), stream("c", "stopping")])?.id).toBe("b");
    expect(openingStream([stream("c", "stopping")])).toBeUndefined();
    expect(openingStream([stream("a"), stream("p", "paused")])?.id).toBe("p");
  });

  it("never offers the link while who can watch is unconfirmed", () => {
    expect(streamLink({ ...stream("a"), visibility_unconfirmed: true })).toEqual({ url: "", visibility: "anyone", hide: true, pending: "visibility" });
    // Stopping it is what matters once it is being stopped.
    expect(streamLink({ ...stream("c", "stopping"), url: null, visibility_unconfirmed: true }).pending).toBe("revoke");
  });

  it("shows a stopping stream as a link whose end is unconfirmed, with no address", () => {
    expect(streamLink(stream("a"))).toEqual({ url: "https://app.yoke.is/live/r/a#t=token", visibility: "anyone", hide: true });
    expect(streamLink({ ...stream("b"), ends_at: 1_766_793_600_000 })).toEqual({ url: "https://app.yoke.is/live/r/b#t=token", visibility: "anyone", hide: true, ends_at: 1_766_793_600_000 });
    expect(streamLink(stream("p", "paused"))).toEqual({ url: "https://app.yoke.is/live/r/p#t=token", visibility: "anyone", hide: true, paused: true });
    expect(streamLink(stream("c", "stopping"))).toEqual({ url: "", visibility: "anyone", hide: true, pending: "revoke" });
  });
});
