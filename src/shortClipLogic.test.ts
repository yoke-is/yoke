import { describe, expect, it } from "vitest";
import { CLIP_LENGTHS, UPLOAD_PAGES, clipEnd, clipMessage, clipName } from "./shortClipLogic";

describe("short clips", () => {
  it("offers the lengths the Mac records", () => {
    expect(CLIP_LENGTHS).toEqual([15, 30, 60]);
  });

  it("opens each site's own upload page and nothing that posts", () => {
    expect(UPLOAD_PAGES.map((p) => p.url)).toEqual(["https://www.youtube.com/upload", "https://www.tiktok.com/upload"]);
  });

  it("reads a path as a clip and null as a recording Stop ended", () => {
    expect(clipEnd("/tmp/yoke-clips/Yoke-short-01J.mp4")).toEqual({ kind: "made", path: "/tmp/yoke-clips/Yoke-short-01J.mp4" });
    expect(clipEnd(null)).toEqual({ kind: "stopped" });
  });

  it("tells a missing Screen Recording and a stopped Yoke apart from other failures", () => {
    expect(clipEnd(null, { kind: "screen-denied", message: "x" })).toEqual({ kind: "screen-denied" });
    expect(clipEnd(null, { kind: "stopped", message: "x" })).toEqual({ kind: "paused" });
    expect(clipEnd(null, { kind: "failed", message: "screencapture: x" })).toEqual({ kind: "failed" });
    expect(clipEnd(null, new Error("x"))).toEqual({ kind: "failed" });
  });

  it("names the file and says Yoke posts nothing", () => {
    expect(clipName("/tmp/yoke-clips/Yoke-short-01J.mp4")).toBe("Yoke-short-01J.mp4");
    expect(clipMessage({ kind: "made", path: "/tmp/yoke-clips/Yoke-short-01J.mp4" })).toBe(
      "Your short is ready: Yoke-short-01J.mp4. Upload it on YouTube or TikTok, signed in there as yourself. Yoke doesn't sign in to them or post for you.",
    );
    expect(clipMessage({ kind: "stopped" })).toBe("Everything was stopped, so the recording ended. Nothing was kept.");
    expect(clipMessage({ kind: "failed" })).toBe("Couldn't record the short. Try again.");
  });
});
