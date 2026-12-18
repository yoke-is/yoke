// The sidebar lists projects in a dropdown under the current one: open it, if it isn't, before using its rows.
export async function openProjectMenu(page) {
  if (!(await page.locator('nav.side .project-menu').count())) await page.locator('nav.side .project-switch').click();
}
