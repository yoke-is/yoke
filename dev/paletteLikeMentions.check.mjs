// ⌘K draws its results as the @ menu does, with the open project's people and chats among them.
//
//   python3 scripts/check-ui.py --base origin/main -- node dev/paletteLikeMentions.check.mjs [OUT_DIR]
//
// Opens the palette empty and with a query, screenshots both (named by SHOT_TAG, so a --base run
// gives before and after shots), and checks each row's icon and two lines when run on this branch.
import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";

const out = process.argv[2] ?? "/tmp/palette-like-mentions";
mkdirSync(out, { recursive: true });
const url = process.env.YOKE_MOCK_URL;
if (!url) throw new Error("run through scripts/check-ui.py, which sets YOKE_MOCK_URL");
const tag = process.env.SHOT_TAG ?? "after";

const browser = await chromium.launch({ headless: true });
let failed = false;
const check = (ok, what) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failed = true; };
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${url}?signedin=1&silent=1&update=none`);
  await page.locator("html[data-mock-ready]").waitFor({ state: "attached" });
  await page.locator(".thread").first().waitFor({ state: "attached" });
  await page.keyboard.press("Meta+k");
  const input = page.locator('.command-palette [role="combobox"]');
  await input.waitFor();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${out}/${tag}-1-open.png` });
  await input.fill("a");
  await page.waitForTimeout(300);
  await page.locator(".command-palette").screenshot({ path: `${out}/${tag}-2-query.png` });
  if (tag === "after") {
    const rows = await page.locator(".command-option").evaluateAll((els) => els.map((r) => ({
      icon: r.firstElementChild?.matches("svg.icon") ?? false,
      lines: !!r.querySelector(".command-option-text .command-option-label") && !!r.querySelector(".command-option-text .command-option-detail"),
    })));
    check(rows.length > 0 && rows.every((r) => r.icon && r.lines), `every row has an icon, a name and a detail line (${rows.length} rows)`);
    const groups = await page.locator(".command-results h2").allTextContents();
    console.log(`groups: ${groups.join(", ")}`);
    check(groups.includes("People") && groups.includes("Chats"), "People and Chats are offered");
    const style = await page.locator(".command-results h2").first().evaluate((h) => getComputedStyle(h).textTransform);
    check(style === "none", "section titles are in sentence case, not upper case");
  }
  check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join("; ")}` : ""}`);
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
