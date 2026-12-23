// Draws Yoke for iPhone's icon set (src-tauri-ios/icons/ios/) from src-tauri-ios/icons/app-icon.svg.
//   node scripts/ios-icons.mjs
// The files keep the names Tauri's Xcode project expects: scripts/ios-project.sh copies them there.
// A screenshot has no alpha channel, which App Store Connect refuses in an app icon.
import { readFileSync, readdirSync } from "node:fs";
import { chromium } from "playwright-core";

const icons = new URL("../src-tauri-ios/icons/", import.meta.url).pathname;
const svg = readFileSync(`${icons}app-icon.svg`, "utf8");
const browser = await chromium.launch();
try {
  for (const name of readdirSync(`${icons}ios`).filter((file) => file.endsWith(".png"))) {
    const [, points, scale] = /^AppIcon-([\d.]+)(?:x[\d.]+)?@(\d)x(?:-1)?\.png$/.exec(name);
    const size = Math.round(points * scale);
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(`<style>body{margin:0}svg{display:block;width:100vw;height:100vh}</style>${svg}`);
    await page.screenshot({ path: `${icons}ios/${name}` });
    await page.close();
  }
} finally {
  await browser.close();
}
