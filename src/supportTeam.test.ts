import { beforeEach, describe, expect, it, vi } from "vitest";

const app = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("./app", () => app);
const platform = vi.hoisted(() => ({ browserGuest: false }));
vi.mock("./platform", () => platform);
const stop = vi.hoisted(() => ({ running: true }));
vi.mock("./stopSignal", () => ({ connectionsRunning: () => stop.running }));

const ADA = { handle: "cs_0011223344556677", name: "Ada Park" };
const SAM = { handle: "cs_8899aabbccddeeff", name: "Sam Ortiz" };

describe("Yoke's support group", () => {
  beforeEach(() => {
    vi.resetModules();
    app.call.mockReset();
    platform.browserGuest = false;
    stop.running = true;
  });

  it("isn't read for the @ menu while everything is stopped; what was read stays offered", async () => {
    const team = await import("./supportTeam");
    stop.running = false;
    expect(team.supportTeamNow("user_a", () => {}, 0)).toEqual([]);
    expect(app.call).not.toHaveBeenCalled();
    stop.running = true;
    app.call.mockResolvedValueOnce([ADA]);
    await team.supportTeam("user_a", 0);
    stop.running = false;
    expect(team.supportTeamNow("user_a", () => {}, 400_000 + Date.now())).toEqual([ADA]);
    expect(app.call).toHaveBeenCalledTimes(1);
  });

  it("is read once per 5 minutes per signed-in person, again for someone else, and not when signed out", async () => {
    const team = await import("./supportTeam");
    app.call.mockResolvedValue([ADA]);
    expect(await team.supportTeam("user_a", 0)).toEqual([ADA]);
    expect(await team.supportTeam("user_a", 299_999)).toEqual([ADA]);
    expect(app.call).toHaveBeenCalledTimes(1);
    expect(app.call).toHaveBeenCalledWith("support_team");
    await team.supportTeam("user_a", 300_000 + Date.now());
    expect(app.call).toHaveBeenCalledTimes(2);
    app.call.mockResolvedValue([SAM]);
    expect(await team.supportTeam("user_b")).toEqual([SAM]);
    expect(await team.supportTeam(null)).toEqual([]);
    expect(team.supportTeamNow("user_b", () => {})).toEqual([]);
    expect(app.call).toHaveBeenCalledTimes(4);
  });

  it("gives none when the read fails, and none in the web app", async () => {
    const team = await import("./supportTeam");
    app.call.mockRejectedValueOnce({ kind: "support", message: "Sign in to Yoke to make a ticket." });
    expect(await team.supportTeam("user_a")).toEqual([]);
    platform.browserGuest = true;
    vi.resetModules();
    const web = await import("./supportTeam");
    expect(await web.supportTeam("user_a")).toEqual([]);
    expect(app.call).toHaveBeenCalledTimes(1);
  });

  it("drops a read that finished after the person changed", async () => {
    const team = await import("./supportTeam");
    let answer!: (v: unknown) => void;
    app.call.mockReturnValueOnce(new Promise((r) => { answer = r; }));
    const then = vi.fn();
    expect(team.supportTeamNow("user_a", then)).toEqual([]);
    team.forgetSupportTeam();
    answer([ADA]);
    await vi.waitFor(() => expect(then).toHaveBeenCalled());
    app.call.mockResolvedValueOnce([SAM]);
    expect(await team.supportTeam("user_a")).toEqual([SAM]);
  });

  it("offers members by the start of a name only once picking one opens something", async () => {
    const team = await import("./supportTeam");
    expect(team.supportChoices([SAM, ADA], "")).toEqual([]);
    team.provideSupportMention(() => {}, { fallback: true });
    expect(team.supportChoices([SAM, ADA], "")).toEqual([ADA, SAM]);
    expect(team.supportChoices([SAM, ADA], "ort")).toEqual([SAM]);
    expect(team.supportChoices([SAM, ADA], "ada")).toEqual([ADA]);
    expect(team.supportChoices([SAM, ADA], "x")).toEqual([]);
    team.provideSupportMention(null, { fallback: true });
    expect(team.supportChoices([SAM, ADA], "")).toEqual([]);
  });
});
