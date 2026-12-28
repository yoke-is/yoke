// An Owner guest whose host has Memory off is told so, with nothing pointing at Settings.
import { chromium } from "playwright-core";
const out = process.env.SHOT_DIR ?? "/tmp";
const tag = process.env.SHOT_TAG ?? "after";
const b = await chromium.launch();
try {
  const p = await b.newPage({ viewport: { width: 1400, height: 900 } });
  await p.goto(process.env.YOKE_MOCK_URL + "?mode=guest&access=owner&memory=off");
  await p.waitForSelector("html[data-mock-ready]");
  await p.locator("nav.side .project-sections > button", { hasText: "Memory" }).click();
  const note = p.locator("main.memory .mem-notice");
  await note.waitFor({ timeout: 10000 });
  const text = await note.innerText();
  console.log("note:", text.replace(/\s+/g, " "));
  await p.screenshot({ path: `${out}/${tag}-owner-memory-off.png` });
  if (/Settings/.test(text)) throw new Error("an Owner guest is pointed at Settings");
  const controls = await p.locator("main.memory button, main.memory a").allInnerTexts();
  if (controls.some((c) => /Settings/.test(c))) throw new Error(`a control points at Settings: ${controls.join(" | ")}`);
} finally {
  await b.close();
}
