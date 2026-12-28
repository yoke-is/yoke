// Opening Settings for the headless checks. Checks that need Settings open go through here, so
// when the way into Settings changes, one function follows it instead of each check timing out.

/** Open Settings the way a person does, from the account menu, and wait until its section list is
 *  on screen. Signed out, the menu opens from the "Settings and updates" button; signed in, from
 *  the row with the person's name, so this clicks whichever opens it. */
export async function openSettings(page) {
  await page.locator('.account [aria-haspopup="menu"]').click();
  await page.getByRole('menuitem', { name: /^Settings/ }).first().click();
  await page.locator('nav.settings-nav').waitFor();
}
