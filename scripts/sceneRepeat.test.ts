import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

it("reads the scene, the run count, how many at once and the throttle, and refuses what can't run", async () => {
  const { repeatArgs } = await import("./screenshots/scene-repeat.mjs");
  expect(repeatArgs(["--scene", "retire-now"])).toEqual({ scene: "retire-now", repeat: 40, parallel: 4, throttle: 1 });
  expect(repeatArgs(["--scene", "retire-now", "--repeat", "3", "--parallel", "8", "--throttle", "6"])).toEqual({ scene: "retire-now", repeat: 3, parallel: 3, throttle: 6 });
  expect(() => repeatArgs([])).toThrow("Pass --scene ID: one of the scenes in scripts/screenshots/release-scenes.mjs");
  expect(() => repeatArgs(["--scene", "no-such-scene"])).toThrow("No scene called no-such-scene in scripts/screenshots/release-scenes.mjs");
  expect(() => repeatArgs(["--scene", "retire-now", "--parallel", "0"])).toThrow("--parallel takes a whole number from 1 up, not 0");
  expect(() => repeatArgs(["--scene", "retire-now", "--throttle", "2.5"])).toThrow("--throttle takes a whole number from 1 up, not 2.5");
  expect(() => repeatArgs(["--scene", "retire-now", "--repeat", "0"])).toThrow("--repeat takes a whole number from 1 up, not 0");
  expect(() => repeatArgs(["--scene", "retire-now", "--repeat", "abc"])).toThrow("--repeat takes a whole number from 1 up, not abc");
});

it("runs every index once, never more than the limit at a time, and keeps results in order", async () => {
  const { pool } = await import("./screenshots/scene-repeat.mjs");
  let now = 0, most = 0;
  const seen: number[] = [];
  const results = await pool(7, 3, async (i: number) => {
    most = Math.max(most, ++now);
    seen.push(i);
    await new Promise((r) => setTimeout(r, (7 - i) * 2));
    now--;
    return i * 10;
  });
  expect(results).toEqual([0, 10, 20, 30, 40, 50, 60]);
  expect(seen.sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(most).toBe(3);
});

it("counts the failed runs and lists each distinct failure once, with the runs it came from", async () => {
  const { summary } = await import("./screenshots/scene-repeat.mjs");
  const lost = "Scene retire-now: \"Press Retire\" (.retire) never showed";
  expect(summary([{ ms: 1200 }, { ms: 3400, error: lost }, { ms: 900 }, { ms: 15100, error: lost }, { ms: 2000, error: "Scene retire-now: Nothing to capture" }])).toEqual([
    "3 of 5 runs failed",
    `2× ${lost}`,
    "   runs 2 (3.4 s), 4 (15.1 s)",
    "1× Scene retire-now: Nothing to capture",
    "   runs 5 (2.0 s)",
  ]);
  expect(summary([{ ms: 10 }, { ms: 20 }])).toEqual(["0 of 2 runs failed"]);
});

it("says to set YOKE_MOCK_URL when it is missing, not a bare Invalid URL", async () => {
  const { execFileSync } = await import("node:child_process");
  const script = fileURLToPath(new URL("./screenshots/scene-repeat.mjs", import.meta.url));
  const run = () => execFileSync("node", [script, "--scene", "retire-now"], { stdio: "pipe", env: { ...process.env, YOKE_MOCK_URL: "" } });
  expect(run).toThrow(/Set YOKE_MOCK_URL to the local dev\/mock\.html/);
}, 30_000);

// A mock page whose scene frames a 400×300 box at (100, 100), and whose steps' controls sit at `step`.
function scenePage(step: { x: number; y: number; width: number; height: number }) {
  const opened: string[] = [];
  const open = async (query: string) => {
    opened.push(query);
    return {
      on: () => {},
      url: () => "http://127.0.0.1/dev/mock.html",
      evaluate: async () => false,
      addStyleTag: async () => {},
      viewportSize: () => ({ width: 1200, height: 900 }),
      locator: () => ({
        count: async () => 1,
        first: () => ({ waitFor: async () => {}, boundingBox: async () => ({ x: 100, y: 100, width: 400, height: 300 }) }),
        all: async () => [{ evaluate: async () => step }],
      }),
      context: () => ({ close: async () => {} }),
    };
  };
  return { open, opened };
}

it("fails a run whose step points at a control outside the frame, as a release capture would", async () => {
  const { runScene } = await import("./screenshots/scene-repeat.mjs");
  const scene = { query: "", steps: [{ text: "Press Retire", at: ".retire" }], run: async () => ({ selector: ".window" }) };
  await expect(runScene("retire-now", scene, scenePage({ x: 200, y: 200, width: 50, height: 20 }).open)).resolves.toBeUndefined();
  await expect(runScene("retire-now", scene, scenePage({ x: 1000, y: 800, width: 50, height: 20 }).open, 100)).rejects.toThrow(
    'Scene retire-now: Nothing in the picture for "Press Retire" (.retire)',
  );
});

it("counts a run that failed once as failed, without the second try a release capture gets", async () => {
  const { runScene } = await import("./screenshots/scene-repeat.mjs");
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const { open, opened } = scenePage({ x: 200, y: 200, width: 50, height: 20 });
    const scene = { query: "q", steps: [], run: async () => { throw Error("page.evaluate: Execution context was destroyed, most likely because of a navigation."); } };
    await expect(runScene("retire-now", scene, open)).rejects.toThrow(/Execution context was destroyed/);
    expect(opened).toEqual(["q"]);
  } finally {
    said.mockRestore();
  }
});
