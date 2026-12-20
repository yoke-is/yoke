// python3 scripts/check-ui.py -- node dev/sharedItemNavigation.check.mjs RECORDINGS_DIR
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const project = "01SEEDLOCAL";
const viewport = { width: 1280, height: 800 };
const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport,
    recordVideo: process.argv[2] ? { dir: process.argv[2], size: viewport } : undefined,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(({ project }) => {
    localStorage.setItem("yoke.view", "board");
    const events = Array.from({ length: 180 }, (_, index) => ({
      type: "sent", id: `m${index}`, at: Date.UTC(2026, 11, 1, 10, index),
      text: index === 20 ? "The shared message from earlier in this project." : `Project update ${index}`,
      to: project, label: "AD",
    }));
    localStorage.setItem(`yoke-mock-thread-${project}`, JSON.stringify(events));
    let next = new URLSearchParams(location.search).has("sharedTask")
      ? { project: "01SEEDREMOTE", kind: "task", id: "yoke-ph1" }
      : { project, kind: "message", id: "m20" };
    let invoke;
    Object.defineProperty((window.__TAURI_INTERNALS__ ??= {}), "invoke", {
      configurable: true,
      get: () => invoke && ((cmd, ...rest) => {
        if (cmd !== "take_shared_item_link") return invoke(cmd, ...rest);
        const destination = next;
        next = null;
        return Promise.resolve(destination);
      }),
      set: (mock) => { invoke = mock; },
    });
    window.openSharedFixture = (destination) => {
      next = destination;
      return invoke("plugin:event|emit", { event: "shared-item-link" });
    };
  }, { project });

  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none`);
  const message = page.locator('.thread [data-msg="m20"].shown');
  await message.waitFor();
  await page.waitForFunction(() => {
    const thread = document.querySelector(".thread")?.getBoundingClientRect();
    const message = document.querySelector('[data-msg="m20"]')?.getBoundingClientRect();
    return thread && message && message.top >= thread.top && message.bottom <= thread.bottom;
  });
  console.log("Launch destination opened the project and scrolled to the earlier message.");

  const open = (kind, id, targetProject = project) => page.evaluate(
    (destination) => window.openSharedFixture(destination), { project: targetProject, kind, id });
  const title = async (id, expected, targetProject = project) => {
    const drawer = page.locator(`[data-scroll-scope="task:${targetProject}:${id}"]`);
    await drawer.locator(".title-edit").waitFor();
    assert.equal(await drawer.locator(".title-edit").inputValue(), expected);
    return drawer;
  };
  await open("task", "yoke-7k2.5");
  await title("yoke-7k2.5", "Ask for microphone access on first use");
  console.log("Warm destination opened the exact task.");
  if (page.video()) await page.waitForTimeout(850);
  await open("epic", "yoke-7k2");
  const epic = await title("yoke-7k2", "Voice composer");
  console.log("A second warm destination opened the epic on a mounted board.");
  if (page.video()) await page.waitForTimeout(850);
  await open("task", "yoke-7k2.5", "another-project");
  await page.getByText("Open this project before opening the shared item.", { exact: true }).waitFor();
  assert.equal(await epic.isVisible(), true);
  await page.goto(`${process.env.YOKE_MOCK_URL}?signedin=1&silent=1&update=none&remotecooks=1&sharedTask=1`);
  await title("yoke-ph1", "Remote work for ph-1", "01SEEDREMOTE");
  console.log("Launch destination switched from the default project and opened the exact task.");
  assert.deepEqual(errors, []);
  await context.close();
  if (page.video()) console.log(`Recording: ${await page.video().path()}`);
} finally {
  await browser.close();
}
