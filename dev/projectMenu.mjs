// The sidebar lists projects in a dropdown under the current one: open it, if it isn't, before using its rows.
export async function openProjectMenu(page) {
  if (!(await page.locator('nav.side .project-menu').count())) await page.locator('nav.side .project-switch').click();
}

// Project settings, from the foot of that menu: its dialog. An invited person's narrow window keeps the
// sidebar behind its Projects button.
export async function openProjectSettings(page) {
  const drawer = page.locator('.guest-pane-toggle[aria-controls="guest-projects"][aria-expanded="false"]');
  if (await drawer.count()) await drawer.click();
  await openProjectMenu(page);
  await page.locator('nav.side .project-menu .project-settings').press('Enter');
  const dialog = page.getByRole('dialog', { name: /^Project settings for / });
  await dialog.waitFor();
  return dialog;
}
