// The sidebar lists projects in a dropdown under the current one: open it, if it isn't, before using its rows.
export async function openProjectMenu(page) {
  if (!(await page.locator('nav.side .project-menu').count())) await page.locator('nav.side .project-switch').click();
}

// Every project, with Rename and Forget or Leave on its row, is in the Browse all window.
export async function openProjectBrowser(page) {
  await openProjectMenu(page);
  await page.locator('nav.side .project-menu .browse').click();
  const dialog = page.locator('dialog.project-browser');
  await dialog.waitFor();
  return dialog;
}
