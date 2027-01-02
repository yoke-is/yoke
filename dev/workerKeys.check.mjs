// Headless check: a Worker preview's Keys in the Ship tab, at a wide and a narrow width. A pasted key
// is saved by name, survives redraws while it is typed, and is nowhere on the page once saved.
//   python3 scripts/check-ui.py -- node dev/workerKeys.check.mjs OUT_DIR
import assert from "node:assert/strict";
import { screenshotFolder } from "./screenshotFolder.mjs";
import { chromium } from "playwright-core";

const out = await screenshotFolder(process.argv[2]);
const browser = await chromium.launch({ headless: true });
const KEY = "sk_test_made-up-key-for-this-check";
try {
  for (const width of [1440, 700]) {
    const page = await browser.newPage({ viewport: { width, height: 1000 } });
    await page.goto(process.env.YOKE_MOCK_URL + "?signedin=1&site=worker&silent=1&update=none");
    await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
    await page.evaluate(async () => { const app = await import("/src/app.ts"); localStorage.setItem("yoke.ship", "deploys"); app.setView("deploy"); });
    const keys = page.getByRole("group", { name: "Keys" });
    await keys.getByText("WEATHER_API_KEY").waitFor();
    // The tab's reads end one after another as it opens, and each redraw can replace the section mid-shot.
    const shoot = (name) => keys.locator("xpath=..").screenshot({ path: `${out}/${name}-${width}.png` });
    const shot = (name) => shoot(name).catch(() => shoot(name)).catch(() => shoot(name));
    await shot("listed");
    await keys.getByRole("button", { name: "Add a key" }).click();
    await page.keyboard.type("SALES_API_KEY_FOR_THE_QUARTERLY_REVENUE_DASHBOARD_IN_EUROPE_2026");
    await page.keyboard.press("Tab");
    await page.keyboard.type(KEY.slice(0, 10));
    // A redraw mid-typing keeps the text, the caret and the focus.
    await page.evaluate(async () => { (await import("/src/app.ts")).render(); });
    await page.keyboard.type(KEY.slice(10));
    assert.equal(await keys.getByLabel("Key value").inputValue(), KEY);
    await shot("typed");
    await page.keyboard.press("Enter");
    await keys.getByText("SALES_API_KEY_FOR").waitFor();
    assert(!(await page.content()).includes(KEY));
    const wide = await keys.evaluate((el) => el.scrollWidth - el.clientWidth);
    assert(wide <= 0, `Keys is ${wide}px too wide at ${width}`);
    await shot("saved");
    await keys.getByRole("button", { name: "Remove WEATHER_API_KEY" }).click();
    await keys.getByText("WEATHER_API_KEY", { exact: true }).waitFor({ state: "detached" });
    // A new product that needs a key gets it before it is ever up.
    await page.getByRole("button", { name: "Add a product" }).click();
    await page.keyboard.type("Sales");
    await page.getByRole("button", { name: "Choose folder" }).click();
    const form = page.getByRole("form", { name: "Add a product" });
    await form.getByText("Builds the Worker in wrangler.toml").waitFor();
    await form.getByRole("button", { name: "Deploy preview" }).click();
    const own = page.getByRole("region", { name: "Keys for Sales" });
    await own.getByRole("button", { name: "Add a key" }).click();
    await page.keyboard.type("API_KEY");
    await page.keyboard.press("Tab");
    await page.keyboard.type(KEY);
    await page.keyboard.press("Enter");
    await own.getByText("API_KEY", { exact: true }).waitFor();
    await page.screenshot({ path: `${out}/product-${width}.png`, fullPage: true });
    await form.getByRole("button", { name: "Deploy preview" }).click();
    await form.waitFor({ state: "detached" });
    const added = page.getByRole("region", { name: "Sales", exact: true });
    await added.getByText("API_KEY", { exact: true }).waitFor();
    assert.equal(await added.getByText("Deploy again to update the live Worker").count(), 0);
    await page.close();
  }
  console.log("worker keys check passed:", out);
} finally { await browser.close(); }
