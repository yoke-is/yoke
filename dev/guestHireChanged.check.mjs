// An Owner guest's Add agents: the host's answer reaches the guest's Yoke as a room frame, after
// which Rust fires guest-changed, so a window reading guest_view on that event sees the new hire.
//   python3 scripts/check-ui.py -- node dev/guestHireChanged.check.mjs
import { chromium } from "playwright-core";
const base = process.env.YOKE_MOCK_URL;
const b = await chromium.launch();
try {
  for (const [flags, state] of [["&held=1", "waiting"], ["", "added"]]) {
    const p = await b.newPage();
    await p.goto(base + `?mode=guest&access=owner&silent=1&update=none${flags}`);
    await p.waitForSelector("html[data-mock-ready]");
    const seen = await p.evaluate(async () => {
      const t = window.__TAURI_INTERNALS__;
      const fired = [];
      const handler = t.transformCallback(() => fired.push(Date.now()));
      await t.invoke("plugin:event|listen", { event: "guest-changed", target: { kind: "Any" }, handler });
      const id = (await t.invoke("list_projects", {}))[0].id;
      const hired = await t.invoke("guest_hire", { id, name: "helper", backend: "codex" });
      await new Promise((r) => setTimeout(r, 50));
      const view = await t.invoke("guest_view", { id });
      return { fired: fired.length, hired: hired.state, hires: view.hires.map((h) => h.name) };
    });
    console.log(flags || "(no flags)", JSON.stringify(seen));
    if (seen.hired !== state) throw new Error(`guest_hire answered ${seen.hired}, not ${state}`);
    if (seen.fired !== 1) throw new Error(`guest-changed fired ${seen.fired} times after guest_hire, not once`);
    if (state === "waiting" && seen.hires.join() !== "helper") throw new Error(`guest_view hires: ${seen.hires}`);
    await p.close();
  }
  console.log("ok");
} finally {
  await b.close();
}
