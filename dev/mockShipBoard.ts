// Ship's Board in the mock (`?shipboard=STATE`), on the sample project's tasks.
import type { ShipBoard, ShipPr } from "../src/shipBoardLogic";

const MINUTE = 60_000;

export function mockShipBoard(how: string | null): ShipBoard {
  const now = Date.now();
  const at = now - 60 * MINUTE;
  const pr = (number: number, title: string, column: ShipPr["column"], ago: number, tasks: string[], more: Partial<ShipPr> = {}): ShipPr => ({
    number, title, url: `https://github.com/acme/notes/pull/${number}`, draft: false, changed_at: at - ago * MINUTE,
    merged_at: column === "open" ? null : at - ago * MINUTE, column, unknown: [],
    tasks: tasks.map((id) => ({ id, from: "commit" })), commits_all_read: true, ...more,
  });
  const board: ShipBoard = {
    repo: "acme/notes", other_repos: [], read_at: now - MINUTE,
    shipped: { state: "known", target: { kind: "releases", name: null }, chosen: false, tag: "v1.8.0", sha: "1f0c5b7e9a3d2c4b6e8f0a1b3c5d7e9f1a2b3c4d", at, compared: "all" },
    stage: null, choices: [], merged_limit: null,
    prs: [
      pr(412, "Settings remembers the last tab", "open", 5, ["yoke-7k2.6", "yoke-7k2.7"]),
      pr(409, "Listen sooner after a pause", "open", 30, ["task-7k2.4"], { draft: true }),
      pr(401, "Capture the mic at 16 kHz", "merged", 60, ["yoke-7k2.1", "yoke-7k2.4"]),
      pr(398, "Fix a typo in the welcome screen", "merged", 90, []),
      pr(390, "Ask for the microphone", "delivered", 300, ["yoke-7k2.5"]),
    ],
  };
  const nothing = { ...board, repo: null, prs: [], shipped: { ...board.shipped, state: "no_repo" as const, target: null, tag: null, sha: null, at: null, compared: null } };
  const long = "a_slow_sign_in_check_doesnt_hold_the_concierges_connection".repeat(3);
  switch (how) {
    case "other": return { ...board, other_repos: ["acme/site"] };
    case "several": return { ...nothing, other_repos: ["acme/notes", "acme/site"] };
    case "none": return nothing;
    case "empty": return { ...board, prs: [] };
    case "ask": return { ...board, shipped: { ...nothing.shipped, state: "ask" }, prs: board.prs.filter((p) => p.column !== "delivered") };
    case "cut": return { ...board, shipped: { ...board.shipped, compared: "cut" }, prs: board.prs.map((p) => (p.number === 390 ? { ...p, column: "merged", unknown: ["delivered"] } : p)) };
    case "many": return { ...board, prs: [...Array.from({ length: 300 }, (_, n) => pr(1300 - n, `Change number ${300 - n}`, "open", n, n % 2 ? ["yoke-7k2.6"] : [])), ...board.prs.filter((p) => p.column !== "open")] };
    case "long": return { ...board, prs: board.prs.map((p) => ({ ...p, title: `${p.title} ${long}` })) };
    default: return board;
  }
}
