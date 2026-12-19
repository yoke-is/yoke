import { describe, expect, it } from "vitest";
import { liveStatus, openingStream, streamLink, type StreamView } from "./liveStreamLogic";

const stream = (id: string, state: StreamView["state"] = "live"): StreamView => ({
  id, project: "p", url: state === "live" ? `https://app.yoke.is/live/r/${id}#k=key` : null,
  visibility: "anyone", hide: true, state,
});

describe("liveStatus", () => {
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
  });

  it("shows a stopping stream as a link whose end is unconfirmed, with no address", () => {
    expect(streamLink(stream("a"))).toEqual({ url: "https://app.yoke.is/live/r/a#k=key", visibility: "anyone", hide: true });
    expect(streamLink(stream("c", "stopping"))).toEqual({ url: "", visibility: "anyone", hide: true, pending: "revoke" });
  });
});
