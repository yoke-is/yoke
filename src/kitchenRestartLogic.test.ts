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

  it("reads agents that stay down until the person starts them", () => {
    expect(restartOf({ kind: "not_running", message: "kitchen chef is not open" })).toEqual({ state: "off" });
  });

  it("leaves every other status alone", () => {
    expect(restartOf(undefined)).toBeNull();
    expect(restartOf("loading")).toBeNull();
    expect(restartOf({ kitchen_id: "i1", agents: [] })).toBeNull();
    expect(restartOf({ kind: "failed", message: "command failed: kitchen status on local: ERR_KITCHEN supervisor unavailable" })).toBeNull();
    expect(restartOf({ kind: "unreachable", message: "can't reach imac" })).toBeNull();
  });
});
