import { describe, expect, it } from "vitest";
import { restartOf } from "./kitchenRestartLogic";

describe("restartOf", () => {
  it("reads Yoke starting a project's agents again", () => {
    expect(restartOf({ kind: "restarting", message: "anything" })).toEqual({ state: "starting" });
  });

  it("keeps kitchen's words for the details of a failed start", () => {
    expect(restartOf({ kind: "restart_failed", message: "command failed: kitchen open on local: Claude is not logged in" }))
      .toEqual({ state: "failed", details: "command failed: kitchen open on local: Claude is not logged in" });
  });

  it("reads agents that aren't running", () => {
    expect(restartOf({ kind: "not_running", message: "kitchen chef is not open" })).toEqual({ state: "off", saved: true, details: "kitchen chef is not open" });
    expect(restartOf({ kind: "concierge_down", message: "It didn't start." })).toEqual({ state: "off", saved: false, details: "It didn't start." });
  });

  it("tells a closed kitchen, which has no agents saved, from one that can come back", () => {
    expect(restartOf({ kind: "kitchen_closed", message: "This project's agents aren't running.", details: "ERR_KITCHEN run kitchen open" }))
      .toEqual({ state: "off", saved: false, details: "ERR_KITCHEN run kitchen open" });
  });

  it("leaves every other status alone", () => {
    expect(restartOf(undefined)).toBeNull();
    expect(restartOf("loading")).toBeNull();
    expect(restartOf({ kitchen_id: "i1", agents: [] })).toBeNull();
    expect(restartOf({ kind: "failed", message: "command failed: kitchen status on local: ERR_KITCHEN supervisor unavailable" })).toBeNull();
    expect(restartOf({ kind: "unreachable", message: "can't reach imac" })).toBeNull();
  });
});
