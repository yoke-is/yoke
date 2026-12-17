// Opening Settings for the headless checks. Checks that need Settings open go through here, so
// when the way into Settings changes, one function follows it instead of each check timing out.

/** Open Settings the way a person does, from the account's "Settings and updates" menu, and wait
 *  until its section list is on screen. */
export async function openSettings(page) {
  await page.getByRole('button', { name: 'Settings and updates' }).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).first().click();
  await page.locator('nav.settings-nav').waitFor();
}
