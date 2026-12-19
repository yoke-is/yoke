// Opening Settings for the headless checks. Checks that need Settings open go through here, so
// when the way into Settings changes, one function follows it instead of each check timing out.

/** Open Settings the way a person does, from the account's menu ("Settings and updates" signed out), and wait
 *  until its section list is on screen. */
export async function openSettings(page) {
  // Signed in, the person's own row opens the same menu.
  const signedIn = page.locator('button.account-row');
  if (await signedIn.count()) await signedIn.click();
  else await page.getByRole('button', { name: 'Settings and updates' }).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).first().click();
  await page.locator('nav.settings-nav').waitFor();
}
